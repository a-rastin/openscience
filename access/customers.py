from access.models import Customer


def resolve_customer(telegram_id: int, display_name: str) -> Customer:
    customer, _ = Customer.objects.get_or_create(
        telegram_id=telegram_id,
        defaults={"display_name": display_name},
    )
    return customer
