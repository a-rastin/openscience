from collections import Counter

from access.models import Customer, UpdateInbox
from outbox import clock
from outbox.telegram import fetch_star_transactions
from payments.models import PaymentAttempt, PaymentReceipt, PaymentReconciliationCase
from payments.services import (
    _amount,
    _fingerprint,
    _receipt_matches_evidence,
    _record_case,
    _text,
    handle_successful_payment,
)


class IncompleteStarHistory(Exception):
    pass


def recovery_history(telegram, *, expected_username):
    identity = telegram.get_me()
    if (
        not isinstance(identity, dict)
        or identity.get("is_bot") is not True
        or not isinstance(identity.get("username"), str)
        or identity["username"].casefold() != expected_username.casefold()
    ):
        raise IncompleteStarHistory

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


def reconcile_charges(transactions, cutoff, *, pending_charges=()):
    decisions = []
    charges = []
    for row in transactions:
        if row["date"] < int(cutoff.timestamp()) and row["id"] not in pending_charges:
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
            _resolve_verified_charge_cases(receipt)
            decisions.append({
                "receipt_id": receipt.pk, "decision": "receipt_verified",
                "transaction_date": evidence["transaction_date"],
            })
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
                _resolve_verified_charge_cases(receipt)
                decisions.append({
                    "receipt_id": receipt.pk, "decision": "receipt_recovered",
                    "transaction_date": evidence["transaction_date"],
                })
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


def _resolve_verified_charge_cases(receipt):
    PaymentReconciliationCase.objects.filter(
        customer=receipt.customer,
        telegram_payment_charge_id=receipt.telegram_payment_charge_id,
        invoice_payload=receipt.invoice_payload,
        amount=receipt.amount,
        status="pending",
        reason__in=["recovery_missing_attempt", "recovery_unverified_inbox_payment"],
    ).update(status="resolved", resolved_at=clock.now())


def restored_payment_updates():
    return [
        row for row in UpdateInbox.objects.filter(
            completed_at__isnull=True, payload__kind="successful_payment",
            payload__chat_type="private",
        ).select_related("customer").iterator()
        if row.sender_id == row.customer.telegram_id
    ]


def quarantine_unverified_updates(rows):
    decisions = []
    for row in rows:
        payload = row.payload
        charge = _text(payload, "telegram_payment_charge_id")[:255]
        invoice = _text(payload, "invoice_payload")[:255]
        receipt = PaymentReceipt.objects.filter(telegram_payment_charge_id=charge).first()
        if receipt is not None and _receipt_matches_evidence(receipt, row.customer, payload):
            continue
        attempt = PaymentAttempt.objects.filter(customer=row.customer, invoice_payload=invoice).first() if invoice else None
        amount = _amount(payload)
        case = quarantine(
            row.customer,
            {
                "telegram_payment_charge_id": charge,
                "invoice_payload": invoice,
                "total_amount": amount if amount is not None and 0 < amount < 2**63 else None,
                "inbox_id": row.pk,
            },
            reason="recovery_unverified_inbox_payment",
            attempt=attempt,
            receipt=receipt,
        )
        decisions.append({"case_id": case.pk, "inbox_id": row.pk, "decision": "inbox_payment_quarantined"})
    return decisions
