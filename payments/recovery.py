from collections import Counter, defaultdict
from uuid import uuid4

from access.models import Customer
from outbox import clock
from outbox.models import RECOVERY_REFUND_HOLD, OutboxWork
from outbox.refunds import ensure_refund_portions, record_refund_evidence, telegram_refund_target
from outbox.telegram import fetch_star_transactions
from payments.models import PaymentAttempt, PaymentReceipt, PaymentReconciliationCase
from payments.services import (
    _fingerprint,
    _receipt_matches_evidence,
    _record_case,
    handle_successful_payment,
)


class IncompleteStarHistory(Exception):
    pass


def recovery_history(telegram):
    transactions, complete = fetch_star_transactions(
        telegram.get_star_transactions, require_stable_pages=True
    )
    if not complete:
        raise IncompleteStarHistory
    return transactions


def quarantine(customer, evidence, *, reason, attempt=None, receipt=None):
    return _record_case(
        customer=customer,
        kind="unmatched_payment" if attempt is None and receipt is None else "conflicting_payment",
        reason=reason,
        fingerprint=_fingerprint({"recovery": evidence, "customer": customer.pk, "reason": reason}),
        evidence=evidence,
        attempt=attempt,
        receipt=receipt,
        obligation=attempt.obligation if attempt else None,
        purpose=attempt.purpose if attempt else "",
        amount=evidence["total_amount"],
        currency="XTR",
        invoice_payload=evidence["invoice_payload"],
        telegram_payment_charge_id=evidence["telegram_payment_charge_id"],
    )


def _attempt_matches_charge(attempt, customer, evidence):
    return (
        attempt is not None
        and attempt.customer_id == customer.pk
        and attempt.invoice_payload == evidence["invoice_payload"]
        and attempt.currency == evidence["currency"]
        and attempt.external_amount == evidence["total_amount"]
    )


def reconcile_charges(transactions, cutoff):
    decisions = []
    charges = []
    for row in transactions:
        if row["date"] < int(cutoff.timestamp()):
            continue
        source = row.get("source")
        if not isinstance(source, dict) or source.get("transaction_type") != "invoice_payment":
            continue
        payer = source.get("user")
        payer_id = payer.get("id") if isinstance(payer, dict) else None
        charge = row.get("id")
        invoice = source.get("invoice_payload", "")
        amount = row.get("amount")
        if (
            type(payer_id) is not int or not 0 < payer_id < 2**63
            or not isinstance(charge, str) or not charge.strip() or len(charge) > 255
            or not isinstance(invoice, str) or len(invoice) > 255
            or type(amount) is not int or not 0 < amount < 2**63
            or row.get("nanostar_amount", 0) != 0
        ):
            raise IncompleteStarHistory
        charges.append({
            "telegram_payment_charge_id": charge,
            "invoice_payload": invoice,
            "total_amount": amount,
            "currency": "XTR",
            "payer_id": payer_id,
            "transaction_date": row["date"],
        })

    charge_counts = Counter(evidence["telegram_payment_charge_id"] for evidence in charges)
    invoice_counts = Counter(evidence["invoice_payload"] for evidence in charges)
    refunded_charges = {
        row.get("id") for row in transactions
        if type(row.get("amount")) is int and row["amount"] < 0 and isinstance(row.get("id"), str)
    }
    for evidence in charges:
        payer_id = evidence["payer_id"]
        charge = evidence["telegram_payment_charge_id"]
        invoice = evidence["invoice_payload"]
        customer, _ = Customer.objects.get_or_create(telegram_id=payer_id)
        attempt = PaymentAttempt.objects.filter(invoice_payload=invoice).first() if invoice else None
        receipt = PaymentReceipt.objects.filter(telegram_payment_charge_id=charge).first()
        multiple = charge_counts[charge] != 1 or (invoice and invoice_counts[invoice] != 1)
        if (
            not multiple and receipt is not None
            and _attempt_matches_charge(attempt, customer, evidence)
            and receipt.attempt_id == attempt.pk and receipt.purpose == attempt.purpose
            and _receipt_matches_evidence(receipt, customer, evidence)
        ):
            decisions.append({"receipt_id": receipt.pk, "decision": "receipt_verified"})
            continue
        if (
            not multiple and receipt is None and charge not in refunded_charges
            and _attempt_matches_charge(attempt, customer, evidence)
            and attempt.approved_at is not None and attempt.status in {"active", "pending"}
        ):
            handle_successful_payment(
                customer, {**evidence, "evidence_source": "get_star_transactions"}, recovery=True
            )
            receipt = PaymentReceipt.objects.filter(telegram_payment_charge_id=charge).first()
            if receipt is not None:
                decisions.append({"receipt_id": receipt.pk, "decision": "receipt_recovered"})
                continue

        related = {customer.pk: (customer, attempt, receipt)}
        if attempt is not None:
            related[attempt.customer_id] = (attempt.customer, attempt, receipt)
        if receipt is not None:
            related[receipt.customer_id] = (receipt.customer, receipt.attempt, receipt)
        for affected, linked_attempt, linked_receipt in related.values():
            reason = "recovery_charge_conflict" if attempt or receipt or multiple else "recovery_missing_attempt"
            case = quarantine(affected, evidence, reason=reason, attempt=linked_attempt, receipt=linked_receipt)
            decisions.append({"case_id": case.pk, "decision": "quarantined"})
    return decisions


def _refund_match(row, *, partner, payer, amount, invoice):
    party = row.get(partner)
    if not isinstance(party, dict):
        return False
    user = party.get("user")
    return (
        row["amount"] == amount
        and row.get("nanostar_amount", 0) == 0
        and party.get("type") == "user"
        and isinstance(user, dict)
        and type(user.get("id")) is int
        and user["id"] == payer
        and party.get("transaction_type", "invoice_payment") == "invoice_payment"
        and (not invoice or party.get("invoice_payload", invoice) == invoice)
    )


def _verify_refund(rows, *, payer, amount, invoice):
    if amount <= 0:
        return "refund_unresolved", None
    originals = [row for row in rows if row["amount"] >= 0]
    refunds = [row for row in rows if row["amount"] < 0]
    original_valid = len(originals) == 1 and _refund_match(
        originals[0], partner="source", payer=payer, amount=amount, invoice=invoice
    )
    if originals and not original_valid:
        return "refund_unresolved", None
    if len(refunds) == 1 and _refund_match(
        refunds[0], partner="receiver", payer=payer, amount=-amount, invoice=invoice
    ):
        return "refund_confirmed", refunds[0]
    if original_valid and not refunds:
        return "refund_not_applied", originals[0]
    return "refund_unresolved", None


def reconcile_refunds(transactions):
    by_charge = defaultdict(list)
    for row in transactions:
        by_charge[row["id"]].append(row)
    decisions = []
    now = clock.now()
    works = OutboxWork.objects.select_for_update().filter(
        work_type="refund", completed_at__isnull=True
    ).order_by("id")
    for work in works.iterator():
        unresolved = False
        try:
            portions = ensure_refund_portions(work)
        except ValueError:
            portions = []
            unresolved = True
            decisions.append({"work_id": work.pk, "decision": "refund_invalid_obligation"})

        external = [
            portion for portion in portions
            if portion.wallet_allocation_id is None and portion.status != "completed"
        ]
        if not external and not unresolved:
            continue
        token = uuid4().hex
        work.claim_token = token
        work.save(update_fields=["claim_token"])
        for portion in external:
            decision, evidence = _reconcile_refund_portion(
                work, portion, by_charge, token=token, now=now
            )
            decisions.append({"work_id": work.pk, "portion_id": portion.pk, "decision": decision, **evidence})
            unresolved |= decision == "refund_unresolved"
        work.refresh_from_db()
        if unresolved:
            work.status = "uncertain"
            work.failure_reason = RECOVERY_REFUND_HOLD
            work.outcome = {"state": "uncertain", "reason": RECOVERY_REFUND_HOLD}
        elif work.failure_reason == RECOVERY_REFUND_HOLD:
            work.failure_reason = ""
        work.claim_token = None
        work.lease_expires_at = None
        work.save(update_fields=["status", "failure_reason", "outcome", "claim_token", "lease_expires_at"])
    return decisions


def _reconcile_refund_portion(work, portion, by_charge, *, token, now):
    try:
        payer, charge, amount = telegram_refund_target(work, portion)
    except ValueError:
        return "refund_unresolved", {}
    receipt = portion.payment_receipt
    invoice = receipt.invoice_payload if receipt else ""
    cases = PaymentReconciliationCase.objects.filter(
        telegram_payment_charge_id=charge, status="pending", reason__startswith="recovery_"
    )
    rows = by_charge[charge]
    if cases.exclude(reason=RECOVERY_REFUND_HOLD).exists() or (
        receipt is not None and portion.amount != receipt.amount
    ):
        decision, match = "refund_unresolved", None
    else:
        decision, match = _verify_refund(rows, payer=payer, amount=amount, invoice=invoice)

    evidence = {
        "method": "get_star_transactions",
        "observations": [
            {"amount": row["amount"], "date": row["date"]} for row in rows
        ],
    }
    if decision == "refund_unresolved":
        portion.status = "uncertain"
        portion.evidence = {"state": "uncertain", "verification": evidence}
        portion.save(update_fields=["status", "evidence", "updated_at"])
        customer = Customer.objects.filter(telegram_id=payer).first()
        if customer is None:
            return decision, {}
        case = quarantine(
            customer,
            {
                "telegram_payment_charge_id": charge, "invoice_payload": invoice,
                "total_amount": amount, "work_id": work.pk, "portion_id": portion.pk,
            },
            reason=RECOVERY_REFUND_HOLD,
            attempt=receipt.attempt if receipt else None,
            receipt=receipt,
        )
        return decision, {"case_id": case.pk}

    applied = decision == "refund_confirmed"
    if not applied and portion.status not in {"in_flight", "uncertain"}:
        if work.failure_reason != RECOVERY_REFUND_HOLD:
            return decision, {"transaction_date": match["date"]}
        portion.status = "uncertain"
        portion.save(update_fields=["status", "updated_at"])
    record_refund_evidence(
        work.pk,
        portion_key=portion.portion_key,
        outcome="completed" if applied else "unsuccessful",
        evidence={
            "state": "succeeded" if applied else "verified_not_refunded",
            "source": "telegram_receipt" if receipt else "telegram_charge",
            "telegram_payment_charge_id": charge,
            "amount": amount,
            "confirmation" if applied else "verification": evidence,
        },
        now=now, claim_token=token, hold_claim=True,
    )
    cases.filter(
        reason=RECOVERY_REFUND_HOLD,
        evidence__portion_id=portion.pk,
    ).update(status="resolved", resolved_at=now)
    return decision, {"transaction_date": match["date"]}
