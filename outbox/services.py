from django.db import transaction

from outbox import clock
from outbox.models import OutboxWork

WORK_TYPES = tuple(choice[0] for choice in OutboxWork.WORK_TYPES)


def commit_obligation(
    *,
    work_type,
    effect_key,
    target_version,
    payload=None,
    next_retry_at=None,
):
    if work_type not in WORK_TYPES:
        raise ValueError(f"unsupported work type: {work_type}")
    if (
        not isinstance(effect_key, str)
        or not effect_key
        or len(effect_key) > 255
    ):
        raise ValueError("invalid effect key")
    if (
        isinstance(target_version, bool)
        or not isinstance(target_version, int)
        or target_version < 1
    ):
        raise ValueError("invalid target version")
    if payload is not None and not isinstance(payload, dict):
        raise ValueError("payload must be an object")
    work, _ = OutboxWork.objects.get_or_create(
        effect_key=effect_key,
        defaults={
            "work_type": work_type,
            "target_version": target_version,
            "payload": payload or {},
            "next_retry_at": next_retry_at or clock.now(),
        },
    )
    return work


def reactivate_waiting_releases(telegram_id, *, now=None):
    now = now or clock.now()
    from orders.models import Order

    reactivated = []
    with transaction.atomic():
        works = list(
            OutboxWork.objects.select_for_update().filter(
                status="waiting_for_membership",
                work_type="file_release",
                completed_at__isnull=True,
            )
        )
        for work in works:
            payload = work.payload if isinstance(work.payload, dict) else {}
            reference = payload.get("order_reference") or payload.get("reference")
            if not isinstance(reference, str) or not reference:
                continue
            order = (
                Order.objects.select_related("customer")
                .filter(reference=reference)
                .first()
            )
            if order is None or order.customer.telegram_id != telegram_id:
                continue
            work.status = "pending"
            work.next_retry_at = now
            work.failure_reason = ""
            work.lease_expires_at = None
            work.claim_token = None
            work.save(
                update_fields=[
                    "status",
                    "next_retry_at",
                    "failure_reason",
                    "lease_expires_at",
                    "claim_token",
                ]
            )
            reactivated.append(work.id)
    return reactivated
