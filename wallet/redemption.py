from dataclasses import dataclass

from django.conf import settings
from django.utils.module_loading import import_string

UNAVAILABLE_MESSAGE = "امکان بررسی کد تخفیف در حال حاضر وجود ندارد."


@dataclass(frozen=True)
class RedemptionOutcome:
    status: str
    code: str = ""
    credit: int = 0
    message: str = ""


class ProductionRedemptionAction:
    def redeem(self, customer, code, *, idempotency_key):
        from wallet.redemptions import redeem_production_code

        receipt = redeem_production_code(
            customer, code, idempotency_key=idempotency_key
        )
        return RedemptionOutcome(
            status=receipt.status,
            code=receipt.code,
            credit=receipt.credit,
            message=receipt.message,
        )


class UnavailableRedemptionAction:
    def redeem(self, customer, code, *, idempotency_key):
        return RedemptionOutcome(
            status="unavailable", code=code, message=UNAVAILABLE_MESSAGE
        )


def get_redemption_action():
    path = getattr(settings, "WALLET_REDEMPTION_ACTION", "")
    if not path:
        return UnavailableRedemptionAction()
    return import_string(path)()


def redeem_discount_code(customer, code, *, idempotency_key):
    try:
        action = get_redemption_action()
    except Exception:
        return UnavailableRedemptionAction().redeem(
            customer, code, idempotency_key=idempotency_key
        )
    try:
        outcome = action.redeem(
            customer, code, idempotency_key=idempotency_key
        )
    except Exception:
        return RedemptionOutcome(
            status="uncertain", code=code, message=UNAVAILABLE_MESSAGE
        )
    if (
        not isinstance(outcome, RedemptionOutcome)
        or outcome.status not in ("confirmed", "rejected", "uncertain", "unavailable")
        or type(outcome.credit) is not int
        or outcome.credit < 0
        or not isinstance(outcome.message, str)
    ):
        return RedemptionOutcome(
            status="uncertain", code=code, message=UNAVAILABLE_MESSAGE
        )
    return outcome
