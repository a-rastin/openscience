from django.db import transaction

from outbox import clock
from outbox.models import OutboxWork, RefundPortion


def refund_specs(payload):
    payload = payload if isinstance(payload, dict) else {}
    items = payload.get("portions") or payload.get("refund_portions")
    specs = []
    if isinstance(items, list) and items:
        for item in items:
            if not isinstance(item, dict):
                raise ValueError("invalid refund portion")
            charge_id = item.get("telegram_payment_charge_id") or item.get(
                "charge_id"
            )
            if not isinstance(charge_id, str) or not charge_id:
                raise ValueError("invalid refund portion")
            portion_key = item.get("portion_key") or item.get("id")
            if not isinstance(portion_key, str) or not portion_key:
                portion_key = charge_id
            specs.append(
                {
                    "portion_key": portion_key,
                    "telegram_payment_charge_id": charge_id,
                }
            )
        return specs
    charge_id = payload.get("telegram_payment_charge_id") or payload.get(
        "charge_id"
    )
    if not isinstance(charge_id, str) or not charge_id:
        raise ValueError("invalid refund payload")
    portion_key = payload.get("portion_key")
    if not isinstance(portion_key, str) or not portion_key:
        portion_key = charge_id
    return [
        {
            "portion_key": portion_key,
            "telegram_payment_charge_id": charge_id,
        }
    ]


def ensure_refund_portions(work):
    portions = []
    for spec in refund_specs(work.payload):
        portion, _ = RefundPortion.objects.get_or_create(
            work=work,
            portion_key=spec["portion_key"],
            defaults={
                "telegram_payment_charge_id": spec[
                    "telegram_payment_charge_id"
                ]
            },
        )
        portions.append(portion)
    return portions


def _portion_summary(work):
    return [
        {"portion_key": portion.portion_key, "status": portion.status}
        for portion in RefundPortion.objects.filter(work=work).order_by("id")
    ]


def record_refund_evidence(
    work_id,
    *,
    portion_key,
    outcome,
    evidence=None,
    now=None,
):
    if outcome not in {"completed", "unsuccessful"}:
        raise ValueError("invalid refund evidence outcome")
    now = now or clock.now()
    with transaction.atomic():
        work = OutboxWork.objects.select_for_update().get(pk=work_id)
        if work.work_type != "refund":
            raise ValueError("work is not a refund")
        ensure_refund_portions(work)
        portion = RefundPortion.objects.select_for_update().get(
            work=work, portion_key=portion_key
        )
        if portion.status == "completed" or work.completed_at is not None:
            return work
        if outcome == "completed":
            portion.status = "completed"
            portion.evidence = evidence or {"state": "completed"}
            portion.save(
                update_fields=["status", "evidence", "updated_at"]
            )
            remaining = list(
                RefundPortion.objects.filter(work=work).exclude(
                    status="completed"
                )
            )
            if not remaining:
                work.status = "completed"
                work.outcome = {
                    "state": "succeeded",
                    "action": "refund_stars",
                    "evidence": "reconciled",
                    "portions": _portion_summary(work),
                }
                work.failure_reason = ""
                work.completed_at = now
                work.lease_expires_at = None
                work.claim_token = None
            elif any(p.status == "uncertain" for p in remaining):
                work.status = "uncertain"
                work.outcome = {"state": "uncertain"}
                work.lease_expires_at = None
                work.claim_token = None
            else:
                work.status = "pending"
                work.outcome = None
                work.next_retry_at = now
                work.lease_expires_at = None
                work.claim_token = None
            work.save()
            return work
        portion.status = "failed"
        portion.evidence = evidence or {"state": "unsuccessful"}
        portion.save(update_fields=["status", "evidence", "updated_at"])
        work.status = "pending"
        work.outcome = None
        work.failure_reason = "refund_unsuccessful"
        work.next_retry_at = now
        work.lease_expires_at = None
        work.claim_token = None
        work.save()
        return work
