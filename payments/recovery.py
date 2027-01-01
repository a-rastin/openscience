from collections import Counter

from access.models import Customer
from outbox.telegram import fetch_star_transactions
from payments.models import PaymentAttempt, PaymentReceipt
from payments.services import (
    _fingerprint,
    _receipt_matches_evidence,
    _record_case,
    handle_successful_payment,
)


class IncompleteStarHistory(Exception):
    pass


def recovery_history(telegram):
    transactions, complete = fetch_star_transactions(telegram.get_star_transactions)
    if not complete or any(
        not isinstance(row, dict) or type(row.get("date")) is not int
        for row in transactions
    ):
        raise IncompleteStarHistory
    return transactions


def quarantine(customer, evidence, *, reason, attempt=None, receipt=None):
    return _record_case(
        customer=customer,
        kind="unmatched_payment" if attempt is None and receipt is None else "conflicting_payment",
        reason=reason,
        fingerprint=_fingerprint({"recovery": evidence, "customer": customer.pk}),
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
            not multiple and receipt is not None and attempt is not None
            and receipt.attempt_id == attempt.pk and receipt.purpose == attempt.purpose
            and _receipt_matches_evidence(receipt, customer, evidence)
        ):
            decisions.append({"receipt_id": receipt.pk, "decision": "receipt_verified"})
            continue
        if (
            not multiple and receipt is None and charge not in refunded_charges
            and attempt is not None and attempt.customer_id == customer.pk
        ):
            handle_successful_payment(customer, {**evidence, "evidence_source": "get_star_transactions"})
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
