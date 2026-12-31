from datetime import timedelta
from uuid import uuid4

from django.conf import settings
from django.db import transaction

from audit.models import ManagerAction
from orders.models import DocumentMirror, FileReference, RetentionReview
from outbox import clock


def channel_copy_status(document):
    mirror = DocumentMirror.objects.filter(file_reference=document).first()
    if mirror is not None and mirror.message_id is not None:
        return "mirrored"
    if mirror is not None:
        return "pending"
    return "not copied"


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


def review_retention(*, actor=None, now=None, force=False):
    now = now or clock.now()
    period_days = int(
        getattr(settings, "RETENTION_REVIEW_PERIOD_DAYS", 30)
    )
    with transaction.atomic():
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
                correlation_key=uuid4().hex,
                before={},
                after={
                    "retained": len(items),
                    "period_start": period_start.isoformat(),
                    "period_end": period_end.isoformat(),
                },
            )
        return review
