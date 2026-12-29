from outbox.models import RefundPortion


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
