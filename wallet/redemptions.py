from dataclasses import dataclass

from django.db import IntegrityError, transaction
from django.db.models import Q

from access.models import Customer, MutationRetry
from outbox import clock
from wallet.models import (
    DiscountCode,
    DiscountCodeRedemption,
    WalletRedemptionPrompt,
)
from wallet.services import grant_credit, wallet_view

CONFIRMED_MESSAGE = "کد تخفیف پذیرفته شد و {credit} استار به کیف پول شما اضافه شد."
UNKNOWN_MESSAGE = "کد تخفیف نامعتبر است."
ALREADY_REDEEMED_MESSAGE = "این کد تخفیف قبلاً استفاده شده است."
EXPIRED_MESSAGE = "مهلت استفاده از این کد تخفیف به پایان رسیده است."
CHANGED_INPUT_MESSAGE = "این درخواست با درخواست قبلی مطابقت ندارد."
INVALID_MESSAGE = "درخواست اعمال کد تخفیف معتبر نیست."
WALLET_PROMPT_MESSAGE = "کد تخفیف خود را وارد کنید"
WALLET_PROMPT_VIEW = {
    "view": "wallet_redeem",
    "message": WALLET_PROMPT_MESSAGE,
    "buttons": [{"text": "بازگشت به کیف پول", "action": "view:wallet"}],
}


class WalletRetryConflict(Exception):
    pass


@dataclass(frozen=True)
class RedemptionReceipt:
    status: str
    code: str
    credit: int
    message: str


def _rejected(code, message):
    return RedemptionReceipt(
        status="rejected", code=code, credit=0, message=message
    )


def _confirmed(redemption):
    credit = redemption.grant.amount
    return RedemptionReceipt(
        status="confirmed",
        code=redemption.code,
        credit=credit,
        message=CONFIRMED_MESSAGE.format(credit=credit),
    )


def _same_input(redemption, customer_id, code):
    return (
        redemption.customer_id == customer_id
        and redemption.code.casefold() == code.casefold()
    )


def redeem_production_code(customer, code, *, idempotency_key):
    if (
        not isinstance(idempotency_key, str)
        or not idempotency_key
        or len(idempotency_key) > 255
    ):
        return _rejected(
            code.strip() if isinstance(code, str) else "", INVALID_MESSAGE
        )
    if not isinstance(code, str):
        return _rejected("", INVALID_MESSAGE)
    normalized = code.strip()
    if not normalized or len(normalized) > 255:
        return _rejected(normalized[:255], INVALID_MESSAGE)
    try:
        with transaction.atomic():
            locked = Customer.objects.select_for_update().get(pk=customer.pk)
            existing = (
                DiscountCodeRedemption.objects.select_related("grant")
                .filter(idempotency_key=idempotency_key)
                .first()
            )
            if existing is not None:
                if not _same_input(existing, locked.pk, normalized):
                    return _rejected(normalized, CHANGED_INPUT_MESSAGE)
                return _confirmed(existing)
            discount = (
                DiscountCode.objects.select_for_update()
                .filter(code__iexact=normalized)
                .first()
            )
            if discount is None:
                return _rejected(normalized, UNKNOWN_MESSAGE)
            if DiscountCodeRedemption.objects.filter(
                discount_code_id=discount.pk
            ).exists():
                return _rejected(normalized, ALREADY_REDEEMED_MESSAGE)
            if (
                discount.deadline is not None
                and clock.now() >= discount.deadline
            ):
                return _rejected(normalized, EXPIRED_MESSAGE)
            scope = sorted(
                discount.offering_scope.values_list("key", flat=True)
            )
            grant = grant_credit(
                locked,
                discount.amount,
                source_reference=f"discount:{discount.pk}",
                offering_scope=scope,
            )
            redemption = DiscountCodeRedemption.objects.create(
                discount_code=discount,
                customer=locked,
                grant=grant,
                idempotency_key=idempotency_key,
                code=normalized,
                amount=discount.amount,
                offering_scope=scope,
            )
            return _confirmed(redemption)
    except IntegrityError:
        existing = (
            DiscountCodeRedemption.objects.select_related("grant")
            .filter(idempotency_key=idempotency_key)
            .first()
        )
        if existing is not None:
            if not _same_input(existing, customer.pk, normalized):
                return _rejected(normalized, CHANGED_INPUT_MESSAGE)
            return _confirmed(existing)
        discount = DiscountCode.objects.filter(
            code__iexact=normalized
        ).first()
        if discount is not None and DiscountCodeRedemption.objects.filter(
            discount_code_id=discount.pk
        ).exists():
            return _rejected(normalized, ALREADY_REDEEMED_MESSAGE)
        raise


def begin_wallet_redemption(customer):
    WalletRedemptionPrompt.objects.update_or_create(customer=customer)
    return dict(WALLET_PROMPT_VIEW)


def clear_wallet_redemption_prompt(customer):
    WalletRedemptionPrompt.objects.filter(customer=customer).delete()


def has_wallet_redemption_prompt(customer):
    return WalletRedemptionPrompt.objects.filter(customer=customer).exists()


def _redemption_body(outcome):
    return {
        "status": outcome.status,
        "code": outcome.code,
        "credit": outcome.credit,
        "message": outcome.message,
    }


def _wallet_redemption_response(customer, code, outcome):
    outcome_code = outcome.code or code
    redemption = {
        "status": outcome.status,
        "code": outcome_code,
        "credit": outcome.credit,
        "message": outcome.message,
    }
    if outcome.status == "confirmed":
        clear_wallet_redemption_prompt(customer)
        view = wallet_view(customer)
        if outcome.message:
            view["message"] = f"{outcome.message}\n\n{view['message']}"
        view["redemption"] = redemption
        return view, 200
    if outcome.status == "rejected":
        return (
            {
                "reason": "discount_code_rejected",
                "action": "view:wallet",
                "message": outcome.message,
                "redemption": redemption,
            },
            400,
        )
    return (
        {
            "reason": f"discount_redemption_{outcome.status}",
            "action": "view:wallet",
            "message": outcome.message,
        },
        409,
    )


def _is_pending_response(result):
    return result.get("reason") in {
        "discount_redemption_uncertain",
        "discount_redemption_unavailable",
    }


def redeem_wallet_code(customer, code, *, retry_key):
    normalized = code.strip() if isinstance(code, str) else ""
    mutation_input = {"code": normalized}
    from wallet import redemption

    with transaction.atomic():
        locked = Customer.objects.select_for_update().get(pk=customer.pk)
        existing = MutationRetry.objects.filter(
            customer=locked, action="wallet_redeem", retry_key=retry_key
        ).first()
        if existing is not None:
            if existing.input != mutation_input:
                raise WalletRetryConflict()
            if not _is_pending_response(existing.result):
                return existing.result, existing.result_status
            outcome = redemption.redeem_discount_code(
                locked, normalized, idempotency_key=retry_key
            )
            result, status = _wallet_redemption_response(
                locked, normalized, outcome
            )
            existing.result = result
            existing.result_status = status
            existing.save(update_fields=["result", "result_status"])
            return result, status
        outcome = redemption.redeem_discount_code(
            locked, normalized, idempotency_key=retry_key
        )
        result, status = _wallet_redemption_response(
            locked, normalized, outcome
        )
        MutationRetry.objects.create(
            customer=locked,
            action="wallet_redeem",
            retry_key=retry_key,
            input=mutation_input,
            result=result,
            result_status=status,
            pending_work_ids=[],
        )
        return result, status
