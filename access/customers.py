from rest_framework.exceptions import APIException

from access.models import Customer

MAX_TELEGRAM_ID = 2**63 - 1


class SenderIdentityRejected(APIException):
    status_code = 400

    def __init__(self, reason, action):
        super().__init__({"reason": reason, "action": action})


def parse_telegram_sender_id(raw: str | None) -> int:
    if raw is None:
        raise SenderIdentityRejected(
            "missing_sender_identity", "provide_telegram_sender_id"
        )
    if not raw.isascii() or not raw.isdigit() or raw.startswith("0"):
        raise SenderIdentityRejected(
            "invalid_sender_identity", "provide_numeric_telegram_sender_id"
        )
    telegram_id = int(raw)
    if telegram_id > MAX_TELEGRAM_ID:
        raise SenderIdentityRejected(
            "invalid_sender_identity", "provide_numeric_telegram_sender_id"
        )
    return telegram_id


def resolve_customer(telegram_id: int, display_name: str) -> Customer:
    customer, _ = Customer.objects.get_or_create(
        telegram_id=telegram_id,
        defaults={"display_name": display_name},
    )
    return customer
