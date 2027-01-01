from datetime import timedelta

from django.conf import settings
from django.db import transaction
from django.db.models import Q

from outbox import clock
from outbox.models import RECOVERY_REFUND_HOLD, OutboxWork


def lease_due_work(*, now=None, lease_seconds=None, limit=100):
    now = now or clock.now()
    if lease_seconds is None:
        lease_seconds = settings.OUTBOX_LEASE_SECONDS
    lease_until = now + timedelta(seconds=lease_seconds)
    with transaction.atomic():
        rows = list(
            OutboxWork.objects.select_for_update(skip_locked=True)
            .filter(
                Q(status="pending")
                | Q(status="uncertain", work_type="refund"),
                completed_at__isnull=True,
                next_retry_at__lte=now,
            )
            .exclude(failure_reason=RECOVERY_REFUND_HOLD)
            .filter(Q(lease_expires_at__isnull=True) | Q(lease_expires_at__lte=now))
            .order_by("next_retry_at", "id")[:limit]
        )
        ids = [row.id for row in rows]
        if ids:
            OutboxWork.objects.filter(id__in=ids).update(
                lease_expires_at=lease_until, claim_token=None
            )
    return ids, lease_until


def dispatch_due(queue, *, now=None, lease_seconds=None, limit=100):
    ids, lease_until = lease_due_work(
        now=now, lease_seconds=lease_seconds, limit=limit
    )
    dispatched = []
    try:
        for work_id in ids:
            queue.enqueue(work_id)
            dispatched.append(work_id)
    except Exception:
        released = [work_id for work_id in ids if work_id not in dispatched]
        if released:
            OutboxWork.objects.filter(
                id__in=released, lease_expires_at=lease_until
            ).update(lease_expires_at=None)
        raise
    return dispatched
