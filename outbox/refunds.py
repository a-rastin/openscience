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
            wallet_allocation_id = item.get("wallet_allocation_id")
            charge_id = item.get("telegram_payment_charge_id") or item.get(
                "charge_id"
            )
            portion_key = item.get("portion_key") or item.get("id")
            if wallet_allocation_id is not None or (
                item.get("source") == "wallet_allocation"
            ):
                if (
                    isinstance(wallet_allocation_id, bool)
                    or not isinstance(wallet_allocation_id, int)
                    or wallet_allocation_id < 1
                ):
                    raise ValueError("invalid refund portion")
                if not isinstance(portion_key, str) or not portion_key:
                    portion_key = f"allocation:{wallet_allocation_id}"
                specs.append(
                    {
                        "portion_key": portion_key,
                        "telegram_payment_charge_id": (
                            charge_id if isinstance(charge_id, str) else ""
                        ),
                        "wallet_allocation_id": wallet_allocation_id,
                        "amount": item.get("amount") or 0,
                    }
                )
                continue
            if not isinstance(charge_id, str) or not charge_id:
                raise ValueError("invalid refund portion")
            if not isinstance(portion_key, str) or not portion_key:
                portion_key = charge_id
            payment_receipt_id = item.get("payment_receipt_id")
            specs.append(
                {
                    "portion_key": portion_key,
                    "telegram_payment_charge_id": charge_id,
                    "payment_receipt_id": (
                        payment_receipt_id
                        if isinstance(payment_receipt_id, int)
                        and not isinstance(payment_receipt_id, bool)
                        else None
                    ),
                    "amount": item.get("amount") or 0,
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
                ],
                "amount": spec.get("amount") or 0,
                "wallet_allocation_id": spec.get("wallet_allocation_id"),
                "payment_receipt_id": spec.get("payment_receipt_id"),
            },
        )
        portions.append(portion)
    return portions


def _portion_summary(work):
    return [
        {"portion_key": portion.portion_key, "status": portion.status}
        for portion in RefundPortion.objects.filter(work=work).order_by("id")
    ]


def declared_refund_total(work):
    payload = work.payload if isinstance(work.payload, dict) else {}
    total = payload.get("deposit_amount")
    if (
        isinstance(total, bool)
        or not isinstance(total, int)
        or total <= 0
    ):
        return None
    return total


def telegram_refund_target(work, portion):
    payload = work.payload if isinstance(work.payload, dict) else {}
    if portion.payment_receipt_id is not None:
        from payments.models import PaymentReceipt

        receipt = (
            PaymentReceipt.objects.select_related("customer")
            .filter(pk=portion.payment_receipt_id)
            .first()
        )
        if receipt is not None:
            telegram_id = receipt.customer.telegram_id
            if isinstance(telegram_id, bool) or not isinstance(telegram_id, int):
                raise ValueError("invalid telegram recipient")
            charge_id = receipt.telegram_payment_charge_id
            if not isinstance(charge_id, str) or not charge_id:
                raise ValueError("invalid refund payload")
            return telegram_id, charge_id, receipt.amount
    telegram_id = payload.get("telegram_id") or payload.get("user_id")
    if isinstance(telegram_id, bool) or not isinstance(telegram_id, int):
        raise ValueError("invalid telegram recipient")
    charge_id = (
        portion.telegram_payment_charge_id
        or payload.get("telegram_payment_charge_id")
        or payload.get("charge_id")
    )
    if not isinstance(charge_id, str) or not charge_id:
        raise ValueError("invalid refund payload")
    amount = portion.amount or payload.get("amount") or 0
    return telegram_id, charge_id, amount


def classify_refund_transactions(
    transactions, *, charge_id, amount, history_complete=True
):
    if not isinstance(transactions, list):
        return "inconclusive", None
    if not isinstance(charge_id, str) or not charge_id:
        return "inconclusive", None
    if (
        isinstance(amount, bool)
        or not isinstance(amount, int)
        or amount <= 0
    ):
        return "inconclusive", None
    matched = []
    for transaction in transactions:
        if not isinstance(transaction, dict):
            continue
        if transaction.get("id") != charge_id:
            continue
        value = transaction.get("amount")
        if isinstance(value, bool) or not isinstance(value, int):
            return "inconclusive", None
        matched.append(transaction)
    for transaction in matched:
        if transaction["amount"] == -amount:
            return "applied", transaction
    if any(transaction["amount"] < 0 for transaction in matched):
        return "inconclusive", None
    originals = [
        transaction
        for transaction in matched
        if transaction["amount"] == amount
    ]
    if (
        originals
        and all(transaction["amount"] == amount for transaction in matched)
        and history_complete
    ):
        return "not_applied", originals[-1]
    return "inconclusive", None


def mark_refunded_obligation(work):
    payload = work.payload if isinstance(work.payload, dict) else {}
    obligation_id = payload.get("deposit_obligation_id")
    if (
        isinstance(obligation_id, bool)
        or not isinstance(obligation_id, int)
        or obligation_id < 1
    ):
        return
    from payments.models import PaymentObligation

    obligation = (
        PaymentObligation.objects.select_for_update()
        .filter(pk=obligation_id)
        .first()
    )
    if obligation is None:
        return
    portions = list(RefundPortion.objects.filter(work=work))
    declared_total = declared_refund_total(work)
    if (
        portions
        and all(portion.status == "completed" for portion in portions)
        and sum(portion.amount for portion in portions) == obligation.amount
        and (
            declared_total is None
            or sum(portion.amount for portion in portions)
            == declared_total
        )
        and obligation.status != "refunded"
    ):
        obligation.status = "refunded"
        obligation.save(update_fields=["status"])


def record_refund_evidence(
    work_id,
    *,
    portion_key,
    outcome,
    evidence=None,
    now=None,
    claim_token=None,
    hold_claim=False,
):
    if outcome not in {"completed", "unsuccessful"}:
        raise ValueError("invalid refund evidence outcome")
    now = now or clock.now()
    with transaction.atomic():
        work = OutboxWork.objects.select_for_update().get(pk=work_id)
        if work.work_type != "refund":
            raise ValueError("work is not a refund")
        if claim_token is not None:
            if work.claim_token != claim_token:
                return None
        elif work.status != "uncertain":
            return work
        ensure_refund_portions(work)
        portion = RefundPortion.objects.select_for_update().get(
            work=work, portion_key=portion_key
        )
        if portion.status == "completed" or work.completed_at is not None:
            return work
        if outcome == "unsuccessful" and portion.status not in {
            "uncertain",
            "in_flight",
        }:
            return work
        if outcome == "completed":
            portion.status = "completed"
            portion.evidence = evidence or {"state": "completed"}
            portion.save(
                update_fields=["status", "evidence", "updated_at"]
            )
            portions = list(RefundPortion.objects.filter(work=work))
            remaining = [
                item for item in portions if item.status != "completed"
            ]
            declared_total = declared_refund_total(work)
            completed_total = sum(
                item.amount
                for item in portions
                if item.status == "completed"
            )
            if not remaining and (
                declared_total is None or completed_total == declared_total
            ):
                work.status = "completed"
                work.outcome = {
                    "state": "succeeded",
                    "action": "refund_stars",
                    "evidence": "reconciled",
                    "portions": _portion_summary(work),
                }
                work.failure_reason = ""
                work.completed_at = now
                if not hold_claim:
                    work.lease_expires_at = None
                    work.claim_token = None
            elif not remaining:
                work.status = "pending"
                work.outcome = None
                work.failure_reason = "refund_total_mismatch"
                work.next_retry_at = now
                if not hold_claim:
                    work.lease_expires_at = None
                    work.claim_token = None
            elif any(p.status == "uncertain" for p in remaining):
                work.status = "uncertain"
                work.outcome = {"state": "uncertain"}
                if not hold_claim:
                    work.lease_expires_at = None
                    work.claim_token = None
            else:
                work.status = "pending"
                work.outcome = None
                work.next_retry_at = now
                if not hold_claim:
                    work.lease_expires_at = None
                    work.claim_token = None
            work.save()
            if work.status == "completed":
                mark_refunded_obligation(work)
            return work
        portion.status = "failed"
        portion.evidence = evidence or {"state": "unsuccessful"}
        portion.save(update_fields=["status", "evidence", "updated_at"])
        work.status = "pending"
        work.outcome = None
        work.failure_reason = "refund_unsuccessful"
        work.next_retry_at = now
        if not hold_claim:
            work.lease_expires_at = None
            work.claim_token = None
        work.save()
        return work


def evidence_summary(evidence):
    if not isinstance(evidence, dict):
        return ""
    parts = []
    if evidence.get("state"):
        parts.append(str(evidence["state"]))
    charge = evidence.get("telegram_payment_charge_id")
    if isinstance(charge, str) and charge:
        parts.append(f"charge={charge}")
    if evidence.get("ledger_entry_id") is not None:
        parts.append(f"ledger_entry_id={evidence['ledger_entry_id']}")
    confirmation = evidence.get("confirmation")
    if isinstance(confirmation, dict):
        method = confirmation.get("method")
        if isinstance(method, str) and method:
            parts.append(f"method={method}")
        transaction = confirmation.get("transaction")
        if isinstance(transaction, dict) and transaction.get("id"):
            parts.append(f"transaction={transaction['id']}")
        if "response" in confirmation or "transaction" in confirmation:
            parts.append("confirmed")
    elif evidence.get("verified") is True:
        parts.append("verified")
    if evidence.get("reason"):
        parts.append(str(evidence["reason"]))
    return " ".join(parts)


def refund_progress(reference):
    work = (
        OutboxWork.objects.filter(
            work_type="refund",
            payload__order_reference=reference,
        )
        .order_by("-id")
        .first()
    )
    portions = (
        list(RefundPortion.objects.filter(work=work).order_by("id"))
        if work is not None
        else []
    )
    payload = work.payload if work is not None and isinstance(work.payload, dict) else {}
    declared_total = payload.get("deposit_amount")
    total = (
        declared_total
        if isinstance(declared_total, int)
        and not isinstance(declared_total, bool)
        and declared_total > 0
        else sum(portion.amount for portion in portions)
    )
    completed = sum(
        portion.amount for portion in portions if portion.status == "completed"
    )
    complete = (
        bool(portions)
        and total > 0
        and completed == total
        and all(portion.status == "completed" for portion in portions)
    )
    return {
        "work": work,
        "portions": portions,
        "total": total,
        "completed": completed,
        "remaining": 0 if complete else max(total - completed, 0),
        "complete": complete,
    }
