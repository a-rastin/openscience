from payments.models import PaymentEvent


def _text(payload, key):
    value = payload.get(key)
    return value if isinstance(value, str) else ""


def _amount(payload):
    value = payload.get("total_amount")
    if isinstance(value, int) and not isinstance(value, bool):
        return value
    return None


def record_event(customer, kind, evidence):
    payload = dict(evidence)
    fields = {
        "currency": _text(payload, "currency"),
        "total_amount": _amount(payload),
        "invoice_payload": _text(payload, "invoice_payload"),
        "telegram_payment_charge_id": _text(
            payload, "telegram_payment_charge_id"
        ),
        "provider_payment_charge_id": _text(
            payload, "provider_payment_charge_id"
        ),
        "refund_id": _text(payload, "refund_id"),
        "payload": payload,
    }
    charge_id = fields["telegram_payment_charge_id"]
    if not charge_id:
        return PaymentEvent.objects.create(
            customer=customer, kind=kind, **fields
        )
    event, _ = PaymentEvent.objects.get_or_create(
        kind=kind,
        telegram_payment_charge_id=charge_id,
        defaults={"customer": customer, **fields},
    )
    return event
