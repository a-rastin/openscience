from datetime import timedelta
from pathlib import Path
from uuid import uuid4

from django.conf import settings
from django.db import transaction
from django.db.models import Q

from audit.models import ManagerAction
from audit.redaction import normalize_reason
from orders.models import (
    DeletionCleanupTask,
    DocumentDeletion,
    DocumentMirror,
    FileReference,
    RetentionReview,
)
from outbox import clock
from outbox.models import OutboxWork
from outbox.telegram import TelegramAdapter, TelegramError


class RetentionUnauthorized(Exception):
    pass


class RetentionNotFound(Exception):
    pass


class RetentionConflict(Exception):
    def __init__(self, reason):
        super().__init__(reason)
        self.reason = reason


def _manager_can_manage(actor):
    return bool(
        getattr(actor, "is_authenticated", False)
        and getattr(actor, "is_active", False)
        and getattr(actor, "is_staff", False)
        and actor.has_perm("orders.change_order")
    )


def _is_uncertain_mirror_work(work):
    return work.status == "uncertain" or (
        isinstance(work.outcome, dict)
        and work.outcome.get("state") == "uncertain"
    )


def channel_copy_status(document):
    deletion = (
        DocumentDeletion.objects.filter(file_reference=document)
        .prefetch_related("cleanup_tasks")
        .first()
    )
    if deletion is not None:
        channel_tasks = [
            task
            for task in deletion.cleanup_tasks.all()
            if task.target_type == "channel_copy"
        ]
        if channel_tasks:
            if any(task.status == "unresolved" for task in channel_tasks):
                return "unresolved removal"
            if all(task.status == "completed" for task in channel_tasks):
                return "removed"
            return "pending removal"
        mirror = (
            DocumentMirror.objects.select_related("work")
            .filter(file_reference=document)
            .first()
        )
        if mirror is not None and mirror.message_id is None:
            if _is_uncertain_mirror_work(mirror.work):
                return "unresolved removal"
            return "deleted before copy"
        return "no known copy"
    mirror = (
        DocumentMirror.objects.select_related("work")
        .filter(file_reference=document)
        .first()
    )
    if mirror is not None and mirror.message_id is not None:
        return "mirrored"
    if mirror is not None:
        if _is_uncertain_mirror_work(mirror.work):
            return "unresolved copy"
        return "pending"
    return "not copied"


def cleanup_status(document):
    deletion = (
        DocumentDeletion.objects.filter(file_reference=document)
        .prefetch_related("cleanup_tasks")
        .first()
    )
    if deletion is None:
        return "none"
    tasks = list(deletion.cleanup_tasks.all())
    if not tasks:
        return "pending"
    if all(task.status == "completed" for task in tasks):
        return "complete"
    unresolved = [
        f"{task.target_type}:{task.failure_reason or task.status}"
        for task in tasks
        if task.status != "completed"
    ]
    return "unresolved: " + ", ".join(unresolved)


def retention_documents():
    return list(
        FileReference.objects.select_related("order")
        .order_by("order_id", "version", "id")
    )


def _snapshot_documents():
    items = []
    for document in retention_documents():
        items.append(
            {
                "file_id": document.pk,
                "order_reference": document.order.reference,
                "reference": document.reference,
                "purpose": document.purpose,
                "version": document.version,
                "available": document.available,
                "channel_copy_status": channel_copy_status(document),
            }
        )
    return items


def review_retention(
    *, actor=None, now=None, force=False, correlation_key=None, reason=""
):
    now = now or clock.now()
    reason = normalize_reason(reason)
    period_days = int(
        getattr(settings, "RETENTION_REVIEW_PERIOD_DAYS", 30)
    )
    with transaction.atomic():
        if actor is not None and correlation_key:
            existing_action = ManagerAction.objects.filter(
                correlation_key=correlation_key
            ).first()
            if existing_action is not None:
                if (
                    existing_action.manager_id != getattr(actor, "pk", None)
                    or existing_action.target_type != "retention_review"
                    or existing_action.operation != "review_retention"
                    or existing_action.reason != reason
                ):
                    raise RetentionConflict("retry_key_conflict")
                review = RetentionReview.objects.filter(
                    pk=existing_action.target_id
                ).first()
                if review is not None:
                    return review
                raise RetentionConflict("review_missing")
        previous = (
            RetentionReview.objects.select_for_update()
            .order_by("-period_end", "-id")
            .first()
        )
        if previous is not None and now < previous.period_end and not force:
            return previous
        period_start = (
            previous.period_end
            if previous is not None and now >= previous.period_end
            else now
        )
        period_end = now + timedelta(days=period_days)
        items = _snapshot_documents()
        review = RetentionReview.objects.create(
            period_start=period_start,
            period_end=period_end,
            reviewed_at=now,
            items=items,
        )
        if actor is not None:
            ManagerAction.objects.create(
                manager=actor,
                target_type="retention_review",
                target_id=str(review.pk),
                operation="review_retention",
                correlation_key=correlation_key or uuid4().hex,
                reason=reason,
                before={},
                after={
                    "retained": len(items),
                    "period_start": period_start.isoformat(),
                    "period_end": period_end.isoformat(),
                },
            )
        return review


def _cancel_document_work(document, *, now):
    works = list(
        OutboxWork.objects.select_for_update()
        .filter(
            Q(payload__document_reference=document.reference)
            | Q(payload__document=document.reference),
            work_type__in=("document_mirror", "file_release"),
        )
        .exclude(status__in=("completed", "skipped"))
    )
    for work in works:
        if work.work_type == "document_mirror" and work.status == "uncertain":
            continue
        work.status = "skipped"
        work.outcome = {
            "state": "skipped",
            "reason": "document_deleted",
        }
        work.failure_reason = "document_deleted"
        work.completed_at = now
        work.lease_expires_at = None
        work.claim_token = None
        work.save(
            update_fields=[
                "status",
                "outcome",
                "failure_reason",
                "completed_at",
                "lease_expires_at",
                "claim_token",
            ]
        )
    return len(works)


def _ensure_cleanup_task(
    deletion,
    *,
    target_type,
    key=None,
    channel_id="",
    message_id=None,
):
    if key is None:
        key = f"channel:{channel_id}:{message_id}"
    task, _created = DeletionCleanupTask.objects.get_or_create(
        deletion=deletion,
        key=key,
        defaults={
            "target_type": target_type,
            "channel_id": channel_id,
            "message_id": message_id,
        },
    )
    return task


def _channel_id_for_mirror(mirror=None):
    return (
        (mirror.channel_id if mirror is not None and mirror.channel_id else "")
        or getattr(settings, "STAFF_CHANNEL_ID", "")
        or getattr(settings, "PRIVATE_CHANNEL_ID", "")
    )


def _unresolved_channel_key(document):
    return f"channel_uncertain:{document.pk}"


def _preserve_unresolved_channel_copy(
    deletion,
    document,
    *,
    channel_id,
    reason,
    outcome,
    work_id=None,
    key=None,
):
    reason = reason or "telegram_outcome_uncertain"
    key = key or _unresolved_channel_key(document)
    evidence = {
        "state": "unverified",
        "reason": reason,
        "source": "uncertain_mirror",
        "work_id": work_id,
        "outcome": outcome,
    }
    task, created = DeletionCleanupTask.objects.get_or_create(
        deletion=deletion,
        key=key,
        defaults={
            "target_type": "channel_copy",
            "channel_id": channel_id,
            "message_id": None,
            "status": "unresolved",
            "failure_reason": reason,
            "evidence": evidence,
        },
    )
    if not created and task.status != "completed" and task.message_id is None:
        task.target_type = "channel_copy"
        task.channel_id = channel_id
        task.status = "unresolved"
        task.failure_reason = reason
        task.evidence = evidence
        task.save(
            update_fields=[
                "target_type",
                "channel_id",
                "status",
                "failure_reason",
                "evidence",
                "updated_at",
            ]
        )
    return task


def preserve_uncertain_mirror_copy(
    work, *, reason="telegram_outcome_uncertain", outcome=None
):
    mirror = (
        DocumentMirror.objects.select_related("file_reference")
        .filter(work=work)
        .first()
    )
    if mirror is None:
        return None
    deletion = DocumentDeletion.objects.filter(
        file_reference=mirror.file_reference
    ).first()
    if deletion is None:
        return None
    return _preserve_unresolved_channel_copy(
        deletion,
        mirror.file_reference,
        channel_id=_channel_id_for_mirror(mirror),
        reason=reason or work.failure_reason,
        outcome=(
            outcome
            if outcome is not None
            else (work.outcome or {"state": "uncertain"})
        ),
        work_id=work.pk,
    )


def track_channel_copy_for_removal(
    deletion_id, *, channel_id, message_id, now=None
):
    if not isinstance(channel_id, str) or not channel_id:
        return None
    if (
        isinstance(message_id, bool)
        or not isinstance(message_id, int)
        or message_id < 1
    ):
        return None
    with transaction.atomic():
        deletion = (
            DocumentDeletion.objects.select_for_update()
            .filter(pk=deletion_id)
            .first()
        )
        if deletion is None:
            return None
        channel_tasks = list(
            DeletionCleanupTask.objects.filter(
                deletion=deletion, target_type="channel_copy"
            ).order_by("id")
        )
        for task in channel_tasks:
            if (
                task.message_id == message_id
                and task.channel_id == channel_id
            ):
                return task
        for task in channel_tasks:
            if task.message_id is None and task.status != "completed":
                previous = task.evidence
                task.channel_id = channel_id
                task.message_id = message_id
                task.status = "pending"
                task.failure_reason = ""
                task.evidence = {
                    "state": "reconciled",
                    "channel_id": channel_id,
                    "message_id": message_id,
                    "previous": previous,
                }
                task.save(
                    update_fields=[
                        "channel_id",
                        "message_id",
                        "status",
                        "failure_reason",
                        "evidence",
                        "updated_at",
                    ]
                )
                return task
        return _ensure_cleanup_task(
            deletion,
            target_type="channel_copy",
            channel_id=channel_id,
            message_id=message_id,
        )


def _remove_private_bytes(document):
    if not document.storage_path:
        return True, "already_absent"
    try:
        root = Path(settings.PRIVATE_DOCUMENT_ROOT).resolve()
        path = Path(document.storage_path).resolve()
        if not path.is_relative_to(root):
            return False, "invalid_storage_path"
    except OSError:
        return False, "invalid_storage_path"
    if not path.exists():
        return True, "already_absent"
    try:
        path.unlink()
    except OSError:
        return False, "storage_removal_failed"
    return True, "removed"


def _mark_cleanup_result(task_id, *, success, reason="", evidence=None):
    with transaction.atomic():
        task = DeletionCleanupTask.objects.select_for_update().get(pk=task_id)
        if task.status == "completed":
            return task
        task.attempts += 1
        if success:
            task.status = "completed"
            task.failure_reason = ""
            task.evidence = evidence or {"state": "removed"}
        else:
            task.status = "unresolved"
            task.failure_reason = reason
            task.evidence = evidence or {
                "state": "unverified",
                "reason": reason,
            }
        task.save(
            update_fields=[
                "status",
                "attempts",
                "failure_reason",
                "evidence",
                "updated_at",
            ]
        )
        return task


def process_deletion_cleanup(
    deletion_id, *, telegram=None, now=None, include_channel=True
):
    deletion = (
        DocumentDeletion.objects.select_related("file_reference")
        .prefetch_related("cleanup_tasks")
        .filter(pk=deletion_id)
        .first()
    )
    if deletion is None:
        return []
    tasks = list(deletion.cleanup_tasks.order_by("id"))
    adapter = telegram
    for task in tasks:
        if task.status == "completed":
            continue
        if task.target_type == "private_bytes":
            success, reason = _remove_private_bytes(deletion.file_reference)
            _mark_cleanup_result(
                task.pk,
                success=success,
                reason=reason,
                evidence={
                    "state": "removed" if success else "unverified",
                    "outcome": reason,
                },
            )
            continue
        if not include_channel:
            continue
        if task.message_id is None:
            if task.status != "unresolved":
                _mark_cleanup_result(
                    task.pk,
                    success=False,
                    reason=task.failure_reason or "channel_copy_unresolved",
                    evidence={
                        "state": "unverified",
                        "reason": task.failure_reason
                        or "channel_copy_unresolved",
                    },
                )
            continue
        if adapter is None:
            adapter = TelegramAdapter()
        try:
            response = adapter.delete_message(
                task.channel_id, task.message_id
            )
        except TelegramError as error:
            if error.ambiguous:
                _mark_cleanup_result(
                    task.pk,
                    success=False,
                    reason=error.reason or "telegram_outcome_uncertain",
                    evidence={
                        "state": "unverified",
                        "reason": error.reason
                        or "telegram_outcome_uncertain",
                    },
                )
            else:
                _mark_cleanup_result(
                    task.pk,
                    success=False,
                    reason=error.reason or "telegram_rejected",
                    evidence={
                        "state": "failed",
                        "reason": error.reason or "telegram_rejected",
                    },
                )
        except Exception:
            _mark_cleanup_result(
                task.pk,
                success=False,
                reason="telegram_outcome_uncertain",
                evidence={
                    "state": "unverified",
                    "reason": "telegram_outcome_uncertain",
                },
            )
        else:
            confirmed = not (
                isinstance(response, dict)
                and response.get("ok") is False
            )
            if confirmed:
                _mark_cleanup_result(
                    task.pk,
                    success=True,
                    reason="",
                    evidence={
                        "state": "removed",
                        "channel_id": task.channel_id,
                        "message_id": task.message_id,
                    },
                )
            else:
                _mark_cleanup_result(
                    task.pk,
                    success=False,
                    reason="telegram_rejected",
                    evidence={
                        "state": "failed",
                        "reason": "telegram_rejected",
                    },
                )
    return list(
        DeletionCleanupTask.objects.filter(deletion=deletion).order_by("id")
    )


def _register_deletion_locked(
    file_reference,
    *,
    actor,
    correlation_key,
    reason,
    now,
):
    existing = DocumentDeletion.objects.filter(
        file_reference=file_reference
    ).first()
    if existing is not None:
        return existing, False
    deletion = DocumentDeletion.objects.create(
        file_reference=file_reference,
        deleted_at=now,
        deleted_by=actor,
        reason=reason,
    )
    file_reference.available = False
    file_reference.save(update_fields=["available"])
    mirrors = list(
        DocumentMirror.objects.select_related("work")
        .filter(file_reference=file_reference)
        .order_by("id")
    )
    known_copies = []
    uncertain_copies = []
    for mirror in mirrors:
        channel_id = _channel_id_for_mirror(mirror)
        work = mirror.work
        if mirror.message_id is not None:
            if channel_id:
                known_copies.append((channel_id, mirror.message_id))
            continue
        in_flight = work.status == "pending" and (
            work.claim_token or work.lease_expires_at is not None
        )
        if _is_uncertain_mirror_work(work) or in_flight:
            uncertain_copies.append(
                (
                    channel_id,
                    work.failure_reason or "telegram_outcome_uncertain",
                    work.outcome
                    or (
                        {"state": "uncertain"}
                        if _is_uncertain_mirror_work(work)
                        else {"state": "in_flight"}
                    ),
                    work.pk,
                )
            )
    _cancel_document_work(file_reference, now=now)
    _ensure_cleanup_task(
        deletion,
        target_type="private_bytes",
        key="private_bytes",
    )
    for channel_id, message_id in known_copies:
        _ensure_cleanup_task(
            deletion,
            target_type="channel_copy",
            channel_id=channel_id,
            message_id=message_id,
        )
    for channel_id, reason, outcome, work_id in uncertain_copies:
        _preserve_unresolved_channel_copy(
            deletion,
            file_reference,
            channel_id=channel_id,
            reason=reason,
            outcome=outcome,
            work_id=work_id,
        )
    ManagerAction.objects.create(
        manager=actor,
        target_type="file_reference",
        target_id=str(file_reference.pk),
        operation="delete_retained_document",
        correlation_key=correlation_key,
        reason=reason or "",
        before={
            "order_reference": file_reference.order.reference,
            "version": file_reference.version,
            "purpose": file_reference.purpose,
            "available": True,
        },
        after={
            "deletion_id": deletion.pk,
            "available": False,
            "version": file_reference.version,
            "purpose": file_reference.purpose,
            "cleanup_targets": deletion.cleanup_tasks.count(),
        },
    )
    client = getattr(settings, "BACKUP_CLIENT_DIRECTORY", "")
    if client:
        from deploy.backup import INVALID_SET, publish_deletion
        from orders.recovery import export_deletion_record

        # Persist authorized deletion intent before committing or removing bytes.
        try:
            publish_deletion(export_deletion_record(deletion), Path(client))
        except INVALID_SET:
            raise RetentionConflict("deletion_evidence_unavailable") from None
    return deletion, True


def delete_retained_document(
    document_id,
    *,
    actor,
    correlation_key,
    reason="",
    telegram=None,
    now=None,
):
    if not _manager_can_manage(actor):
        raise RetentionUnauthorized()
    if (
        not isinstance(correlation_key, str)
        or not correlation_key
        or len(correlation_key) > 64
    ):
        raise RetentionConflict("invalid_correlation_key")
    if reason is not None and not isinstance(reason, str):
        raise RetentionConflict("invalid_reason")
    reason = normalize_reason(reason)
    now = now or clock.now()
    deletion = None
    with transaction.atomic():
        document = (
            FileReference.objects.select_for_update()
            .select_related("order")
            .filter(pk=document_id)
            .first()
        )
        if document is None:
            raise RetentionNotFound()
        existing_action = ManagerAction.objects.filter(
            correlation_key=correlation_key
        ).first()
        if existing_action is not None:
            matches = (
                existing_action.manager_id == actor.pk
                and existing_action.target_type == "file_reference"
                and existing_action.target_id == str(document.pk)
                and existing_action.operation == "delete_retained_document"
                and existing_action.reason == reason
            )
            if not matches:
                raise RetentionConflict("retry_key_conflict")
            deletion = DocumentDeletion.objects.filter(
                file_reference=document
            ).first()
            if deletion is None:
                raise RetentionConflict("deletion_missing")
        else:
            deletion, _created = _register_deletion_locked(
                document,
                actor=actor,
                correlation_key=correlation_key,
                reason=reason or "",
                now=now,
            )
    process_deletion_cleanup(deletion.pk, telegram=telegram, now=now)
    return DocumentDeletion.objects.get(pk=deletion.pk)


def retry_deletion_cleanup(
    deletion_id,
    *,
    actor,
    correlation_key,
    reason="",
    telegram=None,
    now=None,
):
    reason = normalize_reason(reason)
    if not _manager_can_manage(actor):
        raise RetentionUnauthorized()
    if (
        not isinstance(correlation_key, str)
        or not correlation_key
        or len(correlation_key) > 64
    ):
        raise RetentionConflict("invalid_correlation_key")
    now = now or clock.now()
    with transaction.atomic():
        deletion = (
            DocumentDeletion.objects.select_for_update()
            .prefetch_related("cleanup_tasks")
            .filter(pk=deletion_id)
            .first()
        )
        if deletion is None:
            raise RetentionNotFound()
        existing_action = ManagerAction.objects.filter(
            correlation_key=correlation_key
        ).first()
        if existing_action is not None:
            matches = (
                existing_action.manager_id == actor.pk
                and existing_action.target_type == "document_deletion"
                and existing_action.target_id == str(deletion.pk)
                and existing_action.operation == "retry_deletion_cleanup"
                and existing_action.reason == reason
            )
            if not matches:
                raise RetentionConflict("retry_key_conflict")
        else:
            outstanding = [
                task
                for task in deletion.cleanup_tasks.all()
                if task.status != "completed"
            ]
            if not outstanding:
                return deletion
            ManagerAction.objects.create(
                manager=actor,
                target_type="document_deletion",
                target_id=str(deletion.pk),
                operation="retry_deletion_cleanup",
                correlation_key=correlation_key,
                reason=reason,
                before={
                    "outstanding": len(outstanding),
                    "statuses": sorted(
                        {task.status for task in outstanding}
                    ),
                },
                after={
                    "file_reference_id": deletion.file_reference_id,
                    "retry": True,
                },
            )
    process_deletion_cleanup(deletion.pk, telegram=telegram, now=now)
    return DocumentDeletion.objects.get(pk=deletion.pk)
