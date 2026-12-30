import hashlib
import io
import os
import tempfile
import zipfile
from pathlib import Path, PurePosixPath

from django.conf import settings
from django.utils.crypto import salted_hmac

from orders.models import FileReference
from outbox.telegram import TelegramAdapter, TelegramError

MAX_UPLOAD_SIZE = 20_000_000
OFFICE_PARTS = {"word/document.xml", "xl/workbook.xml", "ppt/presentation.xml"}


class DocumentError(Exception):
    pass


def _supported_document(content):
    if content.startswith(b"%PDF-"):
        return content.rstrip().endswith(b"%%EOF")
    if content.startswith((b"$FL2", b"$FL3")):  # SPSS data
        return len(content) >= 176
    if content.startswith(b"PK\x03\x04"):
        try:
            with zipfile.ZipFile(io.BytesIO(content)) as archive:
                entries = archive.infolist()
                names = set(archive.namelist())
                return (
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
        except (ValueError, zipfile.BadZipFile):
            return False
    try:
        text = content.decode("utf-8-sig")
    except UnicodeDecodeError:
        return False
    return bool(text.strip()) and all(
        character.isprintable() or character in "\n\r\t\u200c\u200d"
        for character in text
    )


def register_telegram_document(order, purpose, document, *, retry_key):
    if not isinstance(document, dict):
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
    try:
        content, telegram_size = TelegramAdapter().download_file(file_id, MAX_UPLOAD_SIZE)
    except TelegramError:
        raise DocumentError("document_unavailable") from None
    size = len(content)
    if size > MAX_UPLOAD_SIZE:
        raise DocumentError("document_too_large")
    if any(expected not in (None, size) for expected in (declared_size, telegram_size)):
        raise DocumentError("document_unavailable")
    if not _supported_document(content):
        raise DocumentError("invalid_document")

    # A retry after a database rollback replaces the same private file.
    reference = salted_hmac(
        "orders.private_document", f"{order.pk}:{purpose}:{retry_key}", algorithm="sha256"
    ).hexdigest()
    root = Path(settings.PRIVATE_DOCUMENT_ROOT)
    path = root / reference
    try:
        root.mkdir(mode=0o700, parents=True, exist_ok=True)
        with tempfile.NamedTemporaryFile(dir=root, delete_on_close=False) as upload:
            upload.write(content)
            upload.flush()
            os.fsync(upload.fileno())
            upload.close()
            os.replace(upload.name, path)
    except OSError:
        raise DocumentError("document_unavailable") from None
    FileReference.objects.create(
        order=order,
        reference=reference,
        purpose=purpose,
        storage_path=str(path),
        size=size,
        checksum=hashlib.sha256(content).hexdigest(),
    )
    return reference
