from access.models import Customer
from outbox.telegram import fetch_star_transactions
from payments.models import PaymentAttempt, PaymentReceipt
from payments.services import _fingerprint, _record_case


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
        purpose=attempt.purpose if attempt else "",
        amount=evidence["total_amount"],
        currency="XTR",
        invoice_payload=evidence["invoice_payload"],
        telegram_payment_charge_id=evidence["telegram_payment_charge_id"],
    )


def reconcile_charges(transactions, cutoff):
    decisions = []
    for row in transactions:
        if row["date"] < cutoff.timestamp():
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
        customer, _ = Customer.objects.get_or_create(telegram_id=payer_id)
        evidence = {
            "telegram_payment_charge_id": charge,
            "invoice_payload": invoice,
            "total_amount": amount,
            "currency": "XTR",
            "payer_id": payer_id,
            "transaction_date": row["date"],
        }
        attempt = PaymentAttempt.objects.filter(invoice_payload=invoice).first() if invoice else None
        receipt = PaymentReceipt.objects.filter(telegram_payment_charge_id=charge).first()
        if attempt is None and receipt is None:
            case = quarantine(customer, evidence, reason="recovery_missing_attempt")
            decisions.append({"case_id": case.pk, "decision": "quarantined"})
    return decisions
