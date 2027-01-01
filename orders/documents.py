import hashlib
import io
import os
import secrets
import stat
import tempfile
import zipfile
from pathlib import Path, PurePosixPath

from django.conf import settings
from django.db import IntegrityError, transaction
from django.utils.crypto import salted_hmac

from audit.models import ManagerAction
from audit.redaction import normalize_reason
from orders.models import (
    DELIVERY_ARCHIVE_PURPOSES,
    DocumentDeletion,
    DocumentMirror,
    FileReference,
    Order,
)
from outbox import clock
from outbox.models import OutboxWork
from outbox.services import commit_obligation
from outbox.telegram import TelegramAdapter, TelegramError
from orders.transfers import (
    TransferRejected,
    default_transfer_gate,
    stage_transfer,
)

MAX_UPLOAD_SIZE = 20_000_000
MAX_ARCHIVE_SIZE = 50_000_000
MAX_ARCHIVE_EXPANSION = 100_000_000
SLIDE_OFFERINGS = {
    "thesis_proposal",
    "research_proposal",
    "proposal_editing",
    "thesis",
    "thesis_editing",
}
OFFICE_PARTS = {"word/document.xml", "xl/workbook.xml", "ppt/presentation.xml"}
EXECUTABLE_PREFIXES = (
    b"MZ",
    b"\x7fELF",
    b"#!",
    b"\xca\xfe\xba\xbe",  # Java class
    b"\xfe\xed\xfa\xce",  # Mach-O
    b"\xfe\xed\xfa\xcf",
    b"\xce\xfa\xed\xfe",
    b"\xcf\xfa\xed\xfe",
)
EXECUTABLE_EXTENSIONS = {
    ".exe",
    ".bat",
    ".cmd",
    ".com",
    ".msi",
    ".dll",
    ".scr",
    ".ps1",
    ".sh",
    ".js",
    ".vbs",
    ".jar",
    ".py",
    ".app",
    ".run",
    ".bin",
}
EXTENSION_KINDS = {
    ".pdf": "pdf",
    ".docx": "office",
    ".docm": "office",
    ".xlsx": "office",
    ".pptx": "office",
    ".sav": "spss",
    ".txt": "text",
    ".csv": "text",
    ".md": "text",
}
MIME_KINDS = {
    "application/pdf": "pdf",
    "application/msword": "office",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "office",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "office",
    "application/vnd.openxmlformats-officedocument.presentationml.presentation": "office",
    "text/plain": "text",
    "text/csv": "text",
    "application/x-spss-sav": "spss",
}
EXECUTABLE_MIMES = {
    "application/x-msdownload",
    "application/x-dosexec",
    "application/x-msdos-program",
    "application/x-executable",
    "application/x-sh",
    "text/x-shellscript",
    "application/java-archive",
}


class DocumentError(Exception):
    pass


class DocumentStorageError(Exception):
    pass


class DocumentUnavailable(Exception):
    pass


def load_authorized_document(document):
    if (
        document is None
        or not document.reference
        or not document.available
        or not document.storage_path
        or DocumentDeletion.objects.filter(file_reference=document).exists()
    ):
        raise DocumentUnavailable()
    try:
        root = Path(settings.PRIVATE_DOCUMENT_ROOT).resolve()
        stored = Path(document.storage_path).resolve(strict=True)
        if not stored.is_relative_to(root) or not stored.is_file():
            raise DocumentUnavailable()
        content = stored.read_bytes()
    except OSError:
        raise DocumentUnavailable() from None
    if (
        document.size is not None
        and len(content) != document.size
    ) or (
        document.checksum
        and hashlib.sha256(content).hexdigest() != document.checksum
    ):
        raise DocumentUnavailable()
    return content


class DeliveryArchiveError(Exception):
    def __init__(self, reason, *, order=None, missing=None):
        super().__init__(reason)
        self.reason = reason
        self.order = order
        self.missing = list(missing or [])


def _document_kind(content):
    if content.startswith(EXECUTABLE_PREFIXES) or content[:64].lstrip().startswith(b"#!"):
        return None
    if content.startswith(b"%PDF-") and content.rstrip().endswith(b"%%EOF"):
        return "pdf"
    if content.startswith((b"$FL2", b"$FL3")):  # SPSS data
        return "spss" if len(content) >= 176 else None
    if content.startswith(b"PK\x03\x04"):
        try:
            with zipfile.ZipFile(io.BytesIO(content)) as archive:
                entries = archive.infolist()
                names = set(archive.namelist())
                valid = (
                    "[Content_Types].xml" in names
                    and bool(OFFICE_PARTS & names)
                    and len(names) == len(entries)
                    and all(
                        "\\" not in entry.filename
                        and not entry.filename.startswith("/")
                        and ".." not in PurePosixPath(entry.filename).parts
                        and not entry.filename.lower().endswith("/vbaproject.bin")
                        and not entry.flag_bits & 1
                        for entry in entries
                    )
                )
                return "office" if valid else None
        except (ValueError, zipfile.BadZipFile, OSError, EOFError, RuntimeError):
            return None
    try:
        text = content.decode("utf-8-sig")
    except UnicodeDecodeError:
        return None
    if not text.strip():
        return None
    if not all(
        character.isprintable() or character in "\n\r\t\u200c\u200d"
        for character in text
    ):
        return None
    return "text"


def _expected_kind(document):
    expected = set()
    file_name = document.get("file_name")
    if isinstance(file_name, str) and file_name.strip():
        suffix = Path(file_name.strip()).suffix.lower()
        if suffix in EXECUTABLE_EXTENSIONS:
            return "executable"
        if suffix in EXTENSION_KINDS:
            expected.add(EXTENSION_KINDS[suffix])
    mime_type = document.get("mime_type")
    if isinstance(mime_type, str):
        mime_type = mime_type.split(";", 1)[0].strip().lower()
        if mime_type in EXECUTABLE_MIMES:
            return "executable"
        if mime_type in MIME_KINDS:
            expected.add(MIME_KINDS[mime_type])
    if len(expected) > 1:
        return "executable"
    return next(iter(expected), None)


def _quarantine_root():
    configured = getattr(settings, "PRIVATE_DOCUMENT_QUARANTINE_ROOT", "")
    if configured:
        return Path(configured)
    return Path(settings.PRIVATE_DOCUMENT_ROOT).parent / "quarantine"


def _quarantine(content):
    temp_name = None
    try:
        root = _quarantine_root()
        root.mkdir(mode=0o700, parents=True, exist_ok=True)
        with tempfile.NamedTemporaryFile(dir=root, delete=False) as entry:
            temp_name = entry.name
            entry.write(content)
            entry.flush()
            os.fsync(entry.fileno())
        os.replace(temp_name, root / secrets.token_hex(16))
    except OSError:
        if temp_name:
            try:
                os.unlink(temp_name)
            except OSError:
                pass


class MirrorRetryNotFound(Exception):
    pass


class MirrorRetryConflict(Exception):
    pass


def mirror_retry_conflict_reason(work, *, now=None):
    now = now or clock.now()
    if work.lease_expires_at is not None and work.lease_expires_at > now:
        return "mirror_active"
    if work.status == "exhausted":
        return None
    if work.status == "pending" and work.attempt_count > 0 and work.failure_reason:
        return None
    return "mirror_not_retryable"


def retry_document_mirror(mirror_id, *, actor, correlation_key, reason=""):
    reason = normalize_reason(reason)
    if (
        not isinstance(correlation_key, str)
        or not correlation_key
        or len(correlation_key) > 64
    ):
        raise MirrorRetryConflict("invalid_correlation_key")
    with transaction.atomic():
        mirror = (
            DocumentMirror.objects.select_for_update()
            .select_related("file_reference")
            .filter(pk=mirror_id)
            .first()
        )
        if mirror is None:
            raise MirrorRetryNotFound()
        work = OutboxWork.objects.select_for_update().get(pk=mirror.work_id)
        if (
            work.completed_at is not None
            or work.outcome is not None
            or mirror.message_id is not None
        ):
            raise MirrorRetryConflict("mirror_completed")
        if not mirror.file_reference.available:
            raise MirrorRetryConflict("document_unavailable")
        existing = ManagerAction.objects.filter(
            correlation_key=correlation_key
        ).first()
        if existing is not None:
            if (
                existing.manager_id != getattr(actor, "pk", None)
                or existing.operation != "retry_document_mirror"
                or existing.target_id != str(mirror.pk)
                or existing.reason != reason
            ):
                raise MirrorRetryConflict("retry_key_conflict")
            return mirror
        conflict = mirror_retry_conflict_reason(work)
        if conflict is not None:
            raise MirrorRetryConflict(conflict)
        before = {
            "status": work.status,
            "attempt_count": work.attempt_count,
            "failure_reason": work.failure_reason,
        }
        work.status = "pending"
        work.attempt_count = 0
        work.failure_reason = ""
        work.outcome = None
        work.completed_at = None
        work.next_retry_at = clock.now()
        work.lease_expires_at = None
        work.claim_token = None
        work.save(
            update_fields=[
                "status",
                "attempt_count",
                "failure_reason",
                "outcome",
                "completed_at",
                "next_retry_at",
                "lease_expires_at",
                "claim_token",
            ]
        )
        ManagerAction.objects.create(
            manager=actor,
            target_type="document_mirror",
            target_id=str(mirror.pk),
            operation="retry_document_mirror",
            correlation_key=correlation_key,
            reason=reason,
            before=before,
            after={"status": "pending", "attempt_count": 0},
        )
        return mirror


def _uses_legacy_download(adapter):
    method = getattr(type(adapter), "download_file", None)
    return (
        getattr(method, "__module__", "") != "outbox.telegram"
        or getattr(method, "__name__", "") != "download_file"
    )


def _sha256_file(path):
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        while True:
            chunk = handle.read(64 * 1024)
            if not chunk:
                break
            digest.update(chunk)
    return digest.hexdigest()


def register_telegram_document(
    order,
    purpose,
    document,
    *,
    retry_key,
    version=1,
    revision=None,
    word_only=False,
    telegram=None,
    transfer_gate=None,
):
    if not isinstance(document, dict):
        raise DocumentError("invalid_document")
    if type(version) is not int or version < 1:
        raise DocumentError("invalid_document")
    if revision is not None and (
        not getattr(revision, "pk", None)
        or getattr(revision, "order_id", None) != order.pk
    ):
        raise DocumentError("invalid_document")
    file_id = document.get("file_id")
    if not isinstance(file_id, str) or not file_id.strip() or len(file_id) > 512:
        raise DocumentError("invalid_document")
    declared_size = document.get("file_size")
    if declared_size is not None:
        if type(declared_size) is not int or declared_size < 1:
            raise DocumentError("invalid_document")
        if declared_size > MAX_UPLOAD_SIZE:
            raise DocumentError("document_too_large")
    expected_bytes = declared_size if declared_size is not None else 0
    gate = transfer_gate or default_transfer_gate()
    adapter = telegram or TelegramAdapter()
    try:
        with stage_transfer(expected_bytes, gate=gate) as (
            staged_path,
            _gate,
        ):
            if _uses_legacy_download(adapter):
                content, telegram_size = adapter.download_file(
                    file_id, MAX_UPLOAD_SIZE
                )
                if len(content) > MAX_UPLOAD_SIZE:
                    raise DocumentError("document_too_large")
                staged_path.write_bytes(content)
                size = len(content)
            else:
                try:
                    size, telegram_size = adapter.download_file_to(
                        file_id, staged_path, MAX_UPLOAD_SIZE
                    )
                except TelegramError as exc:
                    if (
                        getattr(exc, "reason", "")
                        == "telegram_file_too_large"
                    ):
                        raise DocumentError("document_too_large") from None
                    raise DocumentError("document_unavailable") from None
                if size > MAX_UPLOAD_SIZE:
                    raise DocumentError("document_too_large")
            if any(
                expected not in (None, size)
                for expected in (declared_size, telegram_size)
            ):
                raise DocumentError("document_unavailable")
            content = staged_path.read_bytes()
            if len(content) != size:
                raise DocumentError("document_unavailable")
            kind = _document_kind(content)
            expected = _expected_kind(document)
            if kind is None or (expected is not None and expected != kind):
                _quarantine(content)
                raise DocumentError("invalid_document")
            if word_only and not _is_editable_docx(content):
                _quarantine(content)
                raise DocumentError("invalid_document")

            # A retry after a database rollback replaces the same private file.
            revision_key = revision.pk if revision is not None else ""
            reference = salted_hmac(
                "orders.private_document",
                f"{order.pk}:{purpose}:{version}:{revision_key}:{retry_key}",
                algorithm="sha256",
            ).hexdigest()
            checksum = hashlib.sha256(content).hexdigest()
            root = Path(settings.PRIVATE_DOCUMENT_ROOT)
            path = root / reference
            temp_name = None
            try:
                root.mkdir(mode=0o700, parents=True, exist_ok=True)
                with tempfile.NamedTemporaryFile(
                    dir=root, delete=False
                ) as upload:
                    temp_name = upload.name
                    with open(staged_path, "rb") as source:
                        while True:
                            chunk = source.read(64 * 1024)
                            if not chunk:
                                break
                            upload.write(chunk)
                    upload.flush()
                    os.fsync(upload.fileno())
                os.replace(temp_name, path)
                temp_name = None
                if (
                    path.stat().st_size != size
                    or _sha256_file(path) != checksum
                ):
                    raise OSError("stored document verification failed")
            except OSError:
                if temp_name:
                    try:
                        os.unlink(temp_name)
                    except OSError:
                        pass
                raise DocumentStorageError() from None
    except TransferRejected:
        raise DocumentError("document_unavailable") from None
    with transaction.atomic():
        file_reference = FileReference.objects.create(
            order=order,
            reference=reference,
            purpose=purpose,
            storage_path=str(path),
            size=size,
            checksum=checksum,
            version=version,
            revision=revision,
        )
        work = commit_obligation(
            work_type="document_mirror",
            effect_key=f"document_mirror:{reference}",
            target_version=version,
            payload={
                "order_reference": order.reference,
                "document_reference": reference,
                "version": version,
                "purpose": purpose,
            },
        )
        DocumentMirror.objects.create(file_reference=file_reference, work=work)
    return reference


def _store_private_archive(reference, content, gate=None):
    checksum = hashlib.sha256(content).hexdigest()
    root = Path(settings.PRIVATE_DOCUMENT_ROOT)
    path = root / reference
    temp_name = None
    gate = gate or default_transfer_gate()
    try:
        with gate.admit(len(content)):
            root.mkdir(mode=0o700, parents=True, exist_ok=True)
            with tempfile.NamedTemporaryFile(
                dir=root, delete=False
            ) as upload:
                temp_name = upload.name
                upload.write(content)
                upload.flush()
                os.fsync(upload.fileno())
            os.replace(temp_name, path)
            temp_name = None
            stored = path.read_bytes()
            if (
                len(stored) != len(content)
                or hashlib.sha256(stored).hexdigest() != checksum
            ):
                raise OSError("stored archive verification failed")
    except TransferRejected:
        raise DocumentStorageError() from None
    except OSError:
        if temp_name:
            try:
                os.unlink(temp_name)
            except OSError:
                pass
        raise DocumentStorageError() from None
    return path, checksum


def _is_editable_docx(content):
    if _document_kind(content) != "office":
        return False
    try:
        with zipfile.ZipFile(io.BytesIO(content)) as archive:
            return "word/document.xml" in archive.namelist()
    except (ValueError, zipfile.BadZipFile, OSError, EOFError, RuntimeError):
        return False


def _is_html(content):
    if content.startswith(EXECUTABLE_PREFIXES) or content[:64].lstrip().startswith(b"#!"):
        return False
    try:
        text = content.decode("utf-8-sig").lstrip().lower()
    except UnicodeDecodeError:
        return False
    return text.startswith("<!doctype html") or text.startswith("<html")


def _validate_delivery_archive(content, offering):
    if not content.startswith(b"PK\x03\x04"):
        raise DeliveryArchiveError("invalid_archive")
    try:
        archive = zipfile.ZipFile(io.BytesIO(content))
    except (ValueError, zipfile.BadZipFile, OSError, EOFError, RuntimeError):
        raise DeliveryArchiveError("invalid_archive") from None
    files = []
    names = set()
    expanded = 0
    try:
        with archive:
            for entry in archive.infolist():
                name = entry.filename
                if (
                    not isinstance(name, str)
                    or not name
                    or "\x00" in name
                    or name.startswith("/")
                    or name.startswith("\\")
                    or "\\" in name
                ):
                    raise DeliveryArchiveError("invalid_archive")
                parts = name.split("/")
                if ".." in parts or ":" in parts[0]:
                    raise DeliveryArchiveError("invalid_archive")
                if name in names:
                    raise DeliveryArchiveError("invalid_archive")
                names.add(name)
                mode = entry.external_attr >> 16
                file_type = stat.S_IFMT(mode)
                if file_type not in (0, stat.S_IFREG, stat.S_IFDIR):
                    raise DeliveryArchiveError("invalid_archive")
                if entry.flag_bits & 0x1:
                    raise DeliveryArchiveError("invalid_archive")
                if entry.is_dir():
                    continue
                chunks = []
                try:
                    with archive.open(entry) as handle:
                        while True:
                            chunk = handle.read(65536)
                            if not chunk:
                                break
                            expanded += len(chunk)
                            if expanded > MAX_ARCHIVE_EXPANSION:
                                raise DeliveryArchiveError("invalid_archive")
                            chunks.append(chunk)
                except DeliveryArchiveError:
                    raise
                except (
                    RuntimeError,
                    zipfile.BadZipFile,
                    NotImplementedError,
                    OSError,
                    EOFError,
                    ValueError,
                ):
                    raise DeliveryArchiveError("invalid_archive") from None
                data = b"".join(chunks)
                if len(data) != entry.file_size:
                    raise DeliveryArchiveError("invalid_archive")
                files.append((name, data))
    except DeliveryArchiveError:
        raise
    except (ValueError, zipfile.BadZipFile, OSError, EOFError, RuntimeError):
        raise DeliveryArchiveError("invalid_archive") from None

    pdf_checksums = []
    docxes = []
    htmls = []
    for name, data in files:
        suffix = PurePosixPath(name).suffix.lower()
        if suffix == ".pdf":
            if _document_kind(data) != "pdf":
                raise DeliveryArchiveError("invalid_archive")
            pdf_checksums.append(hashlib.sha256(data).hexdigest())
        elif suffix == ".docx":
            if not _is_editable_docx(data):
                raise DeliveryArchiveError("invalid_archive")
            docxes.append(name)
        elif suffix in {".html", ".htm"}:
            if not _is_html(data):
                raise DeliveryArchiveError("invalid_archive")
            htmls.append(name)
        else:
            raise DeliveryArchiveError("invalid_archive")

    if offering not in {"paper", *SLIDE_OFFERINGS}:
        raise DeliveryArchiveError("incomplete_archive")
    missing = []
    if not pdf_checksums:
        missing.append("main PDF")
    if not docxes:
        missing.append("main DOCX")
    if offering in SLIDE_OFFERINGS:
        if (
            not pdf_checksums
            or len(pdf_checksums) < 2
            or len(set(pdf_checksums)) < 2
        ):
            missing.append("slides PDF")
        if not htmls:
            missing.append("slides HTML")
    if missing:
        raise DeliveryArchiveError("incomplete_archive", missing=missing)


def register_delivery_archive(
    order_id,
    *,
    content,
    filename,
    expected_version,
    actor,
    correlation_key,
    revision=None,
    reason="",
    transfer_gate=None,
):
    reason = normalize_reason(reason)
    if (
        not getattr(actor, "is_authenticated", False)
        or not getattr(actor, "is_active", False)
        or not getattr(actor, "is_staff", False)
        or not actor.has_perm("orders.change_order")
    ):
        raise DeliveryArchiveError("unauthorized")
    if (
        not isinstance(correlation_key, str)
        or not correlation_key
        or len(correlation_key) > 64
    ):
        raise DeliveryArchiveError("invalid_retry_key")
    if (
        isinstance(expected_version, bool)
        or not isinstance(expected_version, int)
        or expected_version < 1
    ):
        raise DeliveryArchiveError("invalid_version")
    if not isinstance(content, (bytes, bytearray)) or not isinstance(filename, str):
        raise DeliveryArchiveError("invalid_archive")
    if len(content) > MAX_ARCHIVE_SIZE:
        raise DeliveryArchiveError("archive_too_large")
    raw_content = bytes(content)
    gate = transfer_gate or default_transfer_gate()
    try:
        gate.check_capacity(len(raw_content))
    except TransferRejected:
        raise DocumentStorageError() from None
    checksum = hashlib.sha256(raw_content).hexdigest()
    revision_id = revision.pk if revision is not None else None

    try:
        with transaction.atomic():
            order = Order.objects.select_for_update().filter(pk=order_id).first()
            if order is None:
                raise DeliveryArchiveError("order_not_found")
            revision_record = None
            if revision is not None:
                from revisions.models import Revision

                revision_record = (
                    Revision.objects.select_for_update()
                    .filter(pk=revision_id)
                    .first()
                )
            existing_action = ManagerAction.objects.filter(
                correlation_key=correlation_key
            ).first()
            if existing_action is not None:
                matches = (
                    existing_action.manager_id == actor.pk
                    and existing_action.target_type == "order"
                    and existing_action.target_id == str(order.pk)
                    and existing_action.operation == "register_delivery_archive"
                    and existing_action.before.get("version") == expected_version
                    and existing_action.before.get("revision_id") == revision_id
                    and existing_action.after.get("checksum") == checksum
                    and existing_action.after.get("size") == len(raw_content)
                    and existing_action.reason == reason
                )
                if not matches:
                    raise DeliveryArchiveError("archive_retry_conflict", order=order)
                archive = (
                    FileReference.objects.filter(
                        order=order,
                        purpose__in=DELIVERY_ARCHIVE_PURPOSES,
                        version=existing_action.after.get("version"),
                        revision=revision_record,
                    )
                    .first()
                )
                if archive is None:
                    raise DeliveryArchiveError("archive_retry_conflict", order=order)
                return archive
            if revision is not None:
                if (
                    revision_record is None
                    or revision_record.order_id != order.pk
                    or revision_record.status != "confirmed"
                ):
                    raise DeliveryArchiveError("revision_not_confirmed", order=order)
                if order.state not in {
                    "accepted",
                    "ready_for_final_payment",
                    "paid_awaiting_delivery",
                    "delivered",
                }:
                    raise DeliveryArchiveError("order_not_accepted", order=order)
            elif order.state != "accepted":
                raise DeliveryArchiveError("order_not_accepted", order=order)
            if order.version != expected_version:
                raise DeliveryArchiveError("archive_stale_version", order=order)
            existing_archive = FileReference.objects.filter(
                order=order,
                purpose__in=DELIVERY_ARCHIVE_PURPOSES,
                revision=revision_record,
            ).exists()
            if existing_archive:
                raise DeliveryArchiveError("archive_exists", order=order)
            try:
                if not filename.strip().lower().endswith(".zip"):
                    raise DeliveryArchiveError("invalid_archive")
                _validate_delivery_archive(raw_content, order.offering)
            except DeliveryArchiveError as exc:
                if exc.reason == "invalid_archive":
                    _quarantine(raw_content)
                raise

            revision_key = revision_id if revision_id is not None else ""
            reference = salted_hmac(
                "orders.delivery_archive",
                f"{order.pk}:{expected_version}:{revision_key}:{correlation_key}",
                algorithm="sha256",
            ).hexdigest()
            path, checksum = _store_private_archive(
                reference, raw_content, gate=gate
            )
            new_version = order.version + 1
            file_reference = FileReference.objects.create(
                order=order,
                reference=reference,
                purpose="archive",
                storage_path=str(path),
                size=len(raw_content),
                checksum=checksum,
                version=new_version,
                revision=revision_record,
            )
            work = commit_obligation(
                work_type="document_mirror",
                effect_key=f"document_mirror:{reference}",
                target_version=new_version,
                payload={
                    "order_reference": order.reference,
                    "document_reference": reference,
                    "version": new_version,
                    "purpose": "archive",
                },
            )
            DocumentMirror.objects.create(file_reference=file_reference, work=work)
            ManagerAction.objects.create(
                manager=actor,
                target_type="order",
                target_id=str(order.pk),
                operation="register_delivery_archive",
                correlation_key=correlation_key,
                reason=reason,
                before={
                    "state": order.state,
                    "version": expected_version,
                    "order_reference": order.reference,
                    "revision_id": revision_id,
                },
                after={
                    "version": new_version,
                    "order_reference": order.reference,
                    "revision_id": revision_id,
                    "checksum": checksum,
                    "size": len(raw_content),
                },
            )
            order.version = new_version
            order.save(update_fields=["version"])
        return file_reference
    except IntegrityError:
        raise DeliveryArchiveError("archive_exists") from None
        new_version = order.version + 1
        file_reference = FileReference.objects.create(
            order=order,
            reference=reference,
            purpose="archive",
            storage_path=str(path),
            size=len(content),
            checksum=checksum,
            version=new_version,
            revision=revision,
        )
        work = commit_obligation(
            work_type="document_mirror",
            effect_key=f"document_mirror:{reference}",
            target_version=new_version,
            payload={
                "order_reference": order.reference,
                "document_reference": reference,
                "version": new_version,
                "purpose": "archive",
            },
        )
        DocumentMirror.objects.create(file_reference=file_reference, work=work)
        revision_id = revision.pk if revision is not None else None
        ManagerAction.objects.create(
            manager=actor,
            target_type="order",
            target_id=str(order.pk),
            operation="register_delivery_archive",
            correlation_key=correlation_key,
            before={
                "state": order.state,
                "version": expected_version,
                "revision_id": revision_id,
            },
            after={
                "version": new_version,
                "revision_id": revision_id,
                "checksum": checksum,
                "size": len(content),
            },
        )
        order.version = new_version
        order.save(update_fields=["version"])
    return file_reference
