from datetime import datetime, timezone as datetime_timezone
import hashlib
from pathlib import Path
import shutil
from tempfile import TemporaryDirectory

from django.conf import settings
from django.contrib.auth import get_user_model
from django.db import transaction
from django.db.models import Q

from orders.models import (
    DeletionCleanupTask,
    DocumentDeletion,
    DocumentMirror,
    FileReference,
)
from orders.retention import (
    _cancel_document_work,
    _ensure_cleanup_task,
    _preserve_unresolved_channel_copy,
    _remove_private_bytes,
)
from outbox import clock
from outbox.models import OutboxWork


def _parse_datetime(value):
    if isinstance(value, datetime):
        if value.tzinfo is None:
            return value.replace(tzinfo=datetime_timezone.utc)
        return value
    if not isinstance(value, str) or not value:
        return None
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=datetime_timezone.utc)
    return parsed


def _find_file(record):
    reference = record.get("file_reference") or record.get("reference")
    if not isinstance(reference, str) or not reference:
        return None
    queryset = FileReference.objects.select_related("order").filter(
        reference=reference
    )
    order_reference = record.get("order_reference")
    if isinstance(order_reference, str) and order_reference:
        queryset = queryset.filter(order__reference=order_reference)
    return queryset.first()


def _channel_copies_for(deletion, file_reference=None):
    copies = {}
    for task in deletion.cleanup_tasks.all():
        if task.target_type != "channel_copy":
            continue
        if task.channel_id and task.message_id is not None:
            copies[(task.channel_id, task.message_id)] = {
                "channel_id": task.channel_id,
                "message_id": task.message_id,
            }
        elif task.message_id is None and task.status != "completed":
            copies[("unresolved", task.key)] = {
                "channel_id": task.channel_id,
                "message_id": None,
                "key": task.key,
                "status": task.status,
                "failure_reason": task.failure_reason,
                "evidence": task.evidence,
            }
    if file_reference is not None:
        for mirror in DocumentMirror.objects.filter(
            file_reference=file_reference, message_id__isnull=False
        ):
            channel_id = (
                mirror.channel_id
                or getattr(settings, "STAFF_CHANNEL_ID", "")
                or getattr(settings, "PRIVATE_CHANNEL_ID", "")
            )
            if channel_id:
                copies[(channel_id, mirror.message_id)] = {
                    "channel_id": channel_id,
                    "message_id": mirror.message_id,
                }
    return list(copies.values())


def _restore_unresolved_channel_copy(deletion, document, copy):
    evidence = (
        copy.get("evidence")
        if isinstance(copy.get("evidence"), dict)
        else {}
    )
    work_id = evidence.get("work_id")
    if isinstance(work_id, bool) or not isinstance(work_id, int):
        work_id = None
    outcome = evidence.get("outcome")
    return _preserve_unresolved_channel_copy(
        deletion,
        document,
        channel_id=copy.get("channel_id") or "",
        reason=copy.get("failure_reason") or "telegram_outcome_uncertain",
        outcome=outcome if outcome is not None else {"state": "uncertain"},
        work_id=work_id,
        key=copy.get("key"),
    )


def export_deletion_record(deletion):
    document = deletion.file_reference
    return {
        "order_reference": document.order.reference,
        "file_reference": document.reference,
        "purpose": document.purpose,
        "version": document.version,
        "deleted_at": deletion.deleted_at.isoformat(),
        "deleted_by_id": deletion.deleted_by_id,
        "reason": deletion.reason,
        "channel_copies": _channel_copies_for(deletion, document),
    }


def export_deletion_records():
    deletions = (
        DocumentDeletion.objects.select_related("file_reference__order")
        .prefetch_related("cleanup_tasks")
        .order_by("id")
    )
    return [export_deletion_record(deletion) for deletion in deletions]


def _private_bytes_present(document):
    if not document.storage_path:
        return False
    try:
        root = Path(settings.PRIVATE_DOCUMENT_ROOT).resolve()
        path = Path(document.storage_path).resolve()
        return path.is_relative_to(root) and path.exists()
    except OSError:
        return False


def _active_stale_work(document):
    return (
        OutboxWork.objects.filter(
            Q(payload__document_reference=document.reference)
            | Q(payload__document=document.reference),
            work_type__in=("document_mirror", "file_release"),
            completed_at__isnull=True,
        )
        .exclude(status__in=("skipped", "completed", "uncertain"))
        .exists()
    )


def reapply_deletion_records(records, *, now=None):
    if not isinstance(records, list):
        raise ValueError("deletion records must be a list")
    now = now or clock.now()
    reapplied = []
    for record in records:
        if not isinstance(record, dict):
            continue
        file_reference = _find_file(record)
        if file_reference is None:
            continue
        with transaction.atomic():
            document = (
                FileReference.objects.select_for_update()
                .select_related("order")
                .get(pk=file_reference.pk)
            )
            deletion = DocumentDeletion.objects.filter(
                file_reference=document
            ).first()
            if deletion is None:
                actor = None
                actor_id = record.get("deleted_by_id")
                if (
                    isinstance(actor_id, int)
                    and not isinstance(actor_id, bool)
                ):
                    actor = get_user_model().objects.filter(pk=actor_id).first()
                deletion = DocumentDeletion.objects.create(
                    file_reference=document,
                    deleted_at=_parse_datetime(record.get("deleted_at"))
                    or now,
                    deleted_by=actor,
                    reason=str(record.get("reason") or ""),
                )
            if document.available:
                document.available = False
                document.save(update_fields=["available"])
            _cancel_document_work(document, now=now)
            _ensure_cleanup_task(
                deletion,
                target_type="private_bytes",
                key="private_bytes",
            )
            for copy in record.get("channel_copies") or []:
                if not isinstance(copy, dict):
                    continue
                channel_id = copy.get("channel_id")
                message_id = copy.get("message_id")
                if (
                    isinstance(channel_id, str)
                    and channel_id
                    and isinstance(message_id, int)
                    and not isinstance(message_id, bool)
                    and message_id > 0
                ):
                    _ensure_cleanup_task(
                        deletion,
                        target_type="channel_copy",
                        channel_id=channel_id,
                        message_id=message_id,
                    )
                elif (
                    isinstance(channel_id, str)
                    and message_id is None
                    and copy.get("key")
                ):
                    _restore_unresolved_channel_copy(
                        deletion, document, copy
                    )
            for copy in _channel_copies_for(deletion, document):
                if copy["message_id"] is None:
                    _restore_unresolved_channel_copy(
                        deletion, document, copy
                    )
                else:
                    _ensure_cleanup_task(
                        deletion,
                        target_type="channel_copy",
                        channel_id=copy["channel_id"],
                        message_id=copy["message_id"],
                    )
            private_task = DeletionCleanupTask.objects.select_for_update().get(
                deletion=deletion, key="private_bytes"
            )
            success, reason = _remove_private_bytes(document)
            if success:
                if private_task.status != "completed":
                    private_task.status = "completed"
                    private_task.attempts += 1
                    private_task.failure_reason = ""
                    private_task.evidence = {
                        "state": "removed",
                        "outcome": reason,
                        "source": "restore_reapply",
                    }
                    private_task.save(
                        update_fields=[
                            "status",
                            "attempts",
                            "failure_reason",
                            "evidence",
                            "updated_at",
                        ]
                    )
            else:
                private_task.status = "unresolved"
                private_task.attempts += 1
                private_task.failure_reason = reason
                private_task.evidence = {
                    "state": "unverified",
                    "reason": reason,
                    "source": "restore_reapply",
                }
                private_task.save(
                    update_fields=[
                        "status",
                        "attempts",
                        "failure_reason",
                        "evidence",
                        "updated_at",
                    ]
                )
            reapplied.append(deletion)
    return reapplied


def deletion_recovery_issues(records=None):
    issues = []
    checked = set()

    def inspect(document, deletion, record=None):
        key = (document.pk, id(record) if record is not None else None)
        if key in checked:
            return
        checked.add(key)
        order_reference = document.order.reference
        if deletion is None:
            issues.append(
                {
                    "issue": "deletion_record_missing",
                    "file_reference_id": document.pk,
                    "order_reference": order_reference,
                }
            )
        if document.available:
            issues.append(
                {
                    "issue": "access_open",
                    "file_reference_id": document.pk,
                    "order_reference": order_reference,
                }
            )
        if _private_bytes_present(document):
            issues.append(
                {
                    "issue": "deleted_bytes_present",
                    "file_reference_id": document.pk,
                    "order_reference": order_reference,
                }
            )
        if _active_stale_work(document):
            issues.append(
                {
                    "issue": "stale_work_active",
                    "file_reference_id": document.pk,
                    "order_reference": order_reference,
                }
            )
        if deletion is not None:
            tasks = list(deletion.cleanup_tasks.all())
            if not any(
                task.target_type == "private_bytes" for task in tasks
            ):
                issues.append(
                    {
                        "issue": "private_cleanup_missing",
                        "file_reference_id": document.pk,
                        "order_reference": order_reference,
                    }
                )
            expected_copies = list(
                (record or {}).get("channel_copies") or []
            )
            expected_copies.extend(
                _channel_copies_for(
                    deletion,
                    document if record is None else None,
                )
            )
            for copy in expected_copies:
                if not isinstance(copy, dict):
                    continue
                channel_id = copy.get("channel_id")
                message_id = copy.get("message_id")
                if message_id is None and isinstance(channel_id, str):
                    if not any(
                        task.target_type == "channel_copy"
                        and task.channel_id == channel_id
                        and task.message_id is None
                        for task in tasks
                    ):
                        issues.append(
                            {
                                "issue": "channel_copy_untracked",
                                "file_reference_id": document.pk,
                                "order_reference": order_reference,
                            }
                        )
                    continue
                if not channel_id or message_id is None:
                    continue
                if not any(
                    task.target_type == "channel_copy"
                    and task.channel_id == channel_id
                    and task.message_id == message_id
                    for task in tasks
                ):
                    issues.append(
                        {
                            "issue": "channel_copy_untracked",
                            "file_reference_id": document.pk,
                            "order_reference": order_reference,
                        }
                    )

    for deletion in (
        DocumentDeletion.objects.select_related("file_reference__order")
        .prefetch_related("cleanup_tasks")
        .order_by("id")
    ):
        inspect(deletion.file_reference, deletion)
    for record in records or []:
        if not isinstance(record, dict):
            continue
        document = _find_file(record)
        if document is None:
            continue
        deletion = DocumentDeletion.objects.filter(
            file_reference=document
        ).first()
        inspect(document, deletion, record)
    return issues

def _matches_document(path, document):
    with path.open("rb") as stream:
        if document.size is not None and path.stat().st_size != document.size:
            return False
        return hashlib.file_digest(stream, "sha256").hexdigest() == document.checksum


def _recover_copy(source, target, document):
    target.parent.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(prefix=".recover-", dir=target.parent) as temporary:
        path = Path(temporary) / "document"
        with source.open("rb") as stream, path.open("xb") as staged:
            # A known size bounds staging even if the candidate changes during a copy.
            if document.size is None:
                shutil.copyfileobj(stream, staged)
            else:
                remaining = document.size + 1
                while remaining and (chunk := stream.read(min(remaining, 1024 * 1024))):
                    staged.write(chunk)
                    remaining -= len(chunk)
        if not _matches_document(path, document):
            return False
        path.replace(target)
        return True


def recover_documents(*, copies=None):
    root = Path(settings.PRIVATE_DOCUMENT_ROOT).resolve()
    copies = copies.resolve(strict=True) if copies is not None else None
    deleted_paths = set(
        DocumentDeletion.objects.exclude(file_reference__storage_path="")
        .values_list("file_reference__storage_path", flat=True)
    )
    documents = FileReference.objects.filter(available=True, deletion__isnull=True).order_by("id")
    result = {"checked": 0, "verified": 0, "repairs": [], "exceptions": []}
    for document in documents.iterator():
        result["checked"] += 1
        identity = {"file_reference_id": document.pk}
        path = Path(document.storage_path)
        issue = "invalid_storage_path"
        try:
            if path.is_relative_to(root) and path != root and ".." not in path.parts and path.resolve().is_relative_to(root):
                if str(path) in deleted_paths:
                    issue = "deleted_storage_path"
                elif path.is_file() and _matches_document(path, document):
                    result["verified"] += 1
                    continue
                else:
                    issue = "document_checksum_mismatch" if path.is_file() else "document_missing"
                    candidate = copies / path.relative_to(root) if copies is not None else None
                    if candidate is not None and candidate.resolve().is_relative_to(copies) and candidate.is_file():
                        if _recover_copy(candidate, path, document):
                            result["repairs"].append({**identity, "action": "recovered_from_verified_copy"})
                            result["verified"] += 1
                            continue
                        issue = "recovery_copy_mismatch"
        except (OSError, RuntimeError):
            issue = "document_recovery_io_error"
        document.available = False
        document.save(update_fields=["available"])
        result["exceptions"].append({**identity, "issue": issue})
    return result

def restored_deletion_evidence(records):
    reapplied = reapply_deletion_records([*export_deletion_records(), *records])
    issues = [
        {"file_reference_id": issue["file_reference_id"], "issue": issue["issue"]}
        for issue in deletion_recovery_issues(records)
    ]
    tasks = DeletionCleanupTask.objects.exclude(status="completed").order_by("id")
    for task in tasks.iterator():
        issues.append({
            "cleanup_task_id": task.pk,
            "issue": "channel_removal_unverified" if task.target_type == "channel_copy" else "private_removal_unverified",
            "status": task.status,
        })
    for position, record in enumerate(records, start=1):
        if record["channel_copies"] and _find_file(record) is None:
            issues.append({"journal_entry": position, "issue": "channel_removal_unverified", "status": "unmatched"})
    return {"reapplied": len({deletion.pk for deletion in reapplied}), "exceptions": issues}
