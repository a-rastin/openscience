import secrets
from datetime import timedelta

from django.db import IntegrityError, transaction
from django.db.models import Q

from access.models import Customer
from orders.models import Order
from outbox.clock import now as clock_now
from payments.models import PaymentAttempt, PaymentEvent, PaymentObligation
from quotes.models import Quote
from wallet.services import release_installment_credit, reserve_installment_credit

PAYMENT_ATTEMPT_TTL = timedelta(minutes=30)


class CheckoutUnavailable(Exception):
    pass


class QuoteMissing(CheckoutUnavailable):
    pass


class ObligationAlreadyPaid(CheckoutUnavailable):
    pass


class ActiveAttemptExists(CheckoutUnavailable):
    def __init__(self, attempt):
        self.attempt = attempt
        super().__init__("another payment attempt is active")


class AttemptNotFound(Exception):
    pass


class AttemptNotExpired(Exception):
    pass


class AttemptAlreadyApproved(Exception):
    pass


def _attempt_view(attempt):
    return {
        "reference": attempt.reference,
        "purpose": attempt.purpose,
        "status": attempt.status,
        "amount_due": attempt.amount_due,
        "credit_applied": attempt.credit_applied,
        "external_amount": attempt.external_amount,
        "currency": attempt.currency,
        "invoice_payload": attempt.invoice_payload,
        "expires_at": attempt.expires_at.isoformat(),
        "approved_at": (
            attempt.approved_at.isoformat()
            if attempt.approved_at is not None
            else None
        ),
    }


def attempt_summary(attempt):
    summary = _attempt_view(attempt)
    if attempt.obligation_id is not None:
        summary["obligation_kind"] = attempt.obligation.kind
        summary["order_reference"] = (
            attempt.obligation.quote.order.reference
        )
    return summary


def _checkout_view(attempt, quote, order):
    lines = [
        "پرداخت پیش‌پرداخت",
        f"مبلغ قطعی سفارش: {quote.total} استار",
        f"مدت تحویل: {quote.duration} روز",
        f"مبلغ این قسط: {attempt.amount_due} استار",
        f"اعتبار اعمال‌شده: {attempt.credit_applied} استار",
        f"مبلغ قابل پرداخت با استار تلگرام: {attempt.external_amount} استار",
    ]
    result = {
        "view": "checkout",
        "message": "\n".join(lines),
        "quote": {
            "order_reference": order.reference,
            "option": quote.option,
            "total": quote.total,
            "duration": quote.duration,
        },
        "funding": {
            "amount_due": attempt.amount_due,
            "credit_applied": attempt.credit_applied,
            "external_amount": attempt.external_amount,
        },
        "attempt": attempt_summary(attempt),
    }
    if attempt.external_amount > 0:
        result["invoice"] = {
            "title": "پیش‌پرداخت سفارش",
            "description": f"پیش‌پرداخت سفارش {order.reference}",
            "payload": attempt.invoice_payload,
            "currency": attempt.currency,
            "amount": attempt.external_amount,
            "label": "پیش‌پرداخت",
        }
    else:
        result["direct_settlement"] = True
    return result


def _expire_locked(customer, attempt):
    if (
        attempt.status != "active"
        or attempt.approved_at is not None
    ):
        return attempt
    release_installment_credit(customer, attempt.reference)
    attempt.status = "expired"
    attempt.save(update_fields=["status", "updated_at"])
    return attempt


def expire_due_attempts(customer, *, at=None):
    current = at or clock_now()
    attempts = PaymentAttempt.objects.select_for_update().filter(
        customer=customer,
        status="active",
        approved_at__isnull=True,
        expires_at__lte=current,
    )
    for attempt in attempts:
        _expire_locked(customer, attempt)


def start_deposit(customer, order_reference):
    with transaction.atomic():
        locked = Customer.objects.select_for_update().get(pk=customer.pk)
        order = (
            Order.objects.select_for_update()
            .filter(customer=locked, reference=order_reference)
            .first()
        )
        if order is None:
            raise CheckoutUnavailable("order not found")
        quote = Quote.objects.filter(order=order).first()
        if quote is None:
            raise QuoteMissing()
        obligation = (
            PaymentObligation.objects.select_for_update()
            .filter(quote=quote, kind="deposit")
            .first()
        )
        if obligation is None:
            raise QuoteMissing()
        if obligation.status != "unpaid":
            raise ObligationAlreadyPaid()

        expire_due_attempts(locked)
        existing = (
            PaymentAttempt.objects.select_for_update()
            .filter(customer=locked, status="active")
            .first()
        )
        if existing is not None:
            if (
                existing.purpose == "deposit"
                and existing.obligation_id == obligation.pk
            ):
                return _checkout_view(existing, quote, order)
            raise ActiveAttemptExists(existing)

        reference = secrets.token_urlsafe(18)
        attempt = PaymentAttempt.objects.create(
            customer=locked,
            purpose="deposit",
            obligation=obligation,
            reference=reference,
            amount_due=obligation.amount,
            expires_at=clock_now() + PAYMENT_ATTEMPT_TTL,
        )
        try:
            reservation = reserve_installment_credit(
                locked,
                reference,
                kind="deposit",
                offering=order.offering,
                amount_due=obligation.amount,
            )
        except IntegrityError:
            raise
        attempt.credit_applied = reservation.credit_applied
        attempt.external_amount = reservation.stars_due
        if attempt.external_amount > 0:
            payload = secrets.token_urlsafe(24)
            while PaymentAttempt.objects.filter(
                invoice_payload=payload
            ).exists():
                payload = secrets.token_urlsafe(24)
            attempt.invoice_payload = payload
        attempt.save(
            update_fields=[
                "credit_applied",
                "external_amount",
                "invoice_payload",
                "updated_at",
            ]
        )
        return _checkout_view(attempt, quote, order)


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
