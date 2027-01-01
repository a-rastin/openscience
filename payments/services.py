import hashlib
import json
import secrets
from datetime import timedelta

from django.db import IntegrityError, transaction
from django.db.models import Q
from rest_framework.exceptions import APIException

from access.conversation import clear_conversation_prompts
from access.models import Customer
from orders.models import (
    DELIVERY_ARCHIVE_PURPOSES,
    FileReference,
    Order,
)
from orders.services import order_detail
from outbox.clock import now as clock_now
from outbox.services import commit_obligation
from payments.models import (
    PaymentAttempt,
    PaymentEvent,
    PaymentObligation,
    PaymentReceipt,
    PaymentReconciliationCase,
)
from quotes.models import Quote
from referrals.services import (
    close_invitation_eligibility,
    record_final_payment_reward,
)
from revisions.models import Revision
from wallet.models import WalletTopUpPrompt
from wallet.services import (
    grant_credit,
    release_installment_credit,
    reserve_installment_credit,
    spend_installment_credit,
    wallet_view,
)

PAYMENT_ATTEMPT_TTL = timedelta(minutes=30)
_ASCII_DIGITS = str.maketrans(
    "۰۱۲۳۴۵۶۷۸۹٠١٢٣٤٥٦٧٨٩", "01234567890123456789"
)
MAX_TOP_UP_STARS = 10_000


class PaymentRecoveryPending(APIException):
    status_code = 409

    def __init__(self):
        super().__init__({
            "reason": "payment_recovery_pending",
            "action": "paysupport",
            "message": "پرداخت شما در حال بررسی است. برای پیگیری از /paysupport استفاده کنید.",
        })


def recovery_payment_blocked(customer, *, charge_id=""):
    affected = Q(customer=customer)
    if charge_id:
        affected |= Q(telegram_payment_charge_id=charge_id)
    return PaymentReconciliationCase.objects.filter(
        affected, status="pending", reason__startswith="recovery_"
    ).exists()


def _require_reconciled_payment(customer):
    if recovery_payment_blocked(customer):
        raise PaymentRecoveryPending()


class InvalidTopUpAmount(ValueError):
    pass


def parse_top_up_amount(value):
    if isinstance(value, bool):
        raise InvalidTopUpAmount()
    if isinstance(value, int):
        amount = value
    elif isinstance(value, str):
        normalized = value.strip().translate(_ASCII_DIGITS)
        if not normalized or not normalized.isascii() or not normalized.isdigit():
            raise InvalidTopUpAmount()
        normalized = normalized.lstrip("0")
        if not normalized or len(normalized) > len(str(MAX_TOP_UP_STARS)):
            raise InvalidTopUpAmount()
        amount = int(normalized)
    else:
        raise InvalidTopUpAmount()
    if amount <= 0 or amount > MAX_TOP_UP_STARS:
        raise InvalidTopUpAmount()
    return amount


def begin_wallet_top_up(customer):
    with transaction.atomic():
        clear_conversation_prompts(customer)
        WalletTopUpPrompt.objects.update_or_create(customer=customer)
    return {
        "view": "wallet_top_up",
        "message": "مبلغ شارژ کیف پول را به استار کامل وارد کنید",
        "buttons": [{"text": "بازگشت به کیف پول", "action": "view:wallet"}],
    }


def clear_wallet_top_up_prompt(customer):
    WalletTopUpPrompt.objects.filter(customer=customer).delete()


def has_wallet_top_up_prompt(customer):
    return WalletTopUpPrompt.objects.filter(customer=customer).exists()


class CheckoutUnavailable(Exception):
    pass


class QuoteMissing(CheckoutUnavailable):
    pass


class ObligationAlreadyPaid(CheckoutUnavailable):
    pass


class FinalPaymentNotReady(CheckoutUnavailable):
    pass


class ReleaseTargetMissing(CheckoutUnavailable):
    pass


class RevisionNotFound(CheckoutUnavailable):
    pass


class RevisionFeeNotRequired(CheckoutUnavailable):
    pass


class RevisionFeeAlreadyPaid(CheckoutUnavailable):
    pass


class RevisionAmountMismatch(CheckoutUnavailable):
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


class AttemptNotApproved(Exception):
    pass


_TRANSPORT_EVIDENCE_KEYS = {
    "update_id",
    "retry_key",
    "display_name",
    "chat_type",
    "text",
}


def _fingerprint(value):
    raw = json.dumps(
        value,
        sort_keys=True,
        separators=(",", ":"),
        ensure_ascii=False,
        default=str,
    )
    return hashlib.sha256(raw.encode()).hexdigest()


def _record_case(
    *,
    customer,
    kind,
    reason,
    fingerprint,
    evidence=None,
    attempt=None,
    obligation=None,
    receipt=None,
    event=None,
    purpose="",
    amount=None,
    currency="",
    invoice_payload="",
    telegram_payment_charge_id="",
):
    case, _ = PaymentReconciliationCase.objects.get_or_create(
        evidence_fingerprint=fingerprint,
        defaults={
            "customer": customer,
            "attempt": attempt,
            "obligation": obligation,
            "receipt": receipt,
            "event": event,
            "kind": kind,
            "reason": reason,
            "purpose": purpose,
            "amount": amount,
            "currency": currency,
            "invoice_payload": invoice_payload,
            "telegram_payment_charge_id": telegram_payment_charge_id,
            "evidence": evidence if isinstance(evidence, dict) else {},
        },
    )
    return case


def mark_attempt_uncertainty(
    customer,
    attempt_reference,
    *,
    reason="telegram_outcome_uncertain",
    evidence=None,
):
    with transaction.atomic():
        locked = Customer.objects.select_for_update().get(pk=customer.pk)
        attempt = (
            PaymentAttempt.objects.select_for_update()
            .filter(customer=locked, reference=attempt_reference)
            .first()
        )
        if attempt is None:
            raise AttemptNotFound()
        if attempt.status not in {"active", "pending"} or attempt.approved_at is None:
            raise AttemptNotApproved()
        if attempt.status == "active" or attempt.approval_delivery != "unknown":
            attempt.status = "pending"
            attempt.approval_delivery = "unknown"
            attempt.save(
                update_fields=["status", "approval_delivery", "updated_at"]
            )
        _record_case(
            customer=locked,
            kind="attempt_uncertain",
            reason=reason,
            fingerprint=_fingerprint(
                {"kind": "attempt_uncertain", "attempt_id": attempt.pk}
            ),
            evidence=evidence,
            attempt=attempt,
            obligation=(
                PaymentObligation.objects.get(pk=attempt.obligation_id)
                if attempt.obligation_id is not None
                else None
            ),
            purpose=attempt.purpose,
            amount=(
                attempt.external_amount
                if attempt.external_amount > 0
                else attempt.amount_due
            ),
            currency=attempt.currency,
            invoice_payload=attempt.invoice_payload or "",
        )
        return attempt


def record_precheckout_outcome(customer, data):
    outcome = data.get("outcome")
    invoice_payload = data.get("invoice_payload")
    if outcome not in {"delivered", "unknown"}:
        return {"ok": True}
    if not isinstance(invoice_payload, str) or not invoice_payload:
        return {"ok": True}
    with transaction.atomic():
        locked = Customer.objects.select_for_update().get(pk=customer.pk)
        attempt = (
            PaymentAttempt.objects.select_for_update()
            .filter(customer=locked, invoice_payload=invoice_payload)
            .first()
        )
        if attempt is None or attempt.approved_at is None:
            return {"ok": True}
        if outcome == "delivered":
            if (
                attempt.status == "active"
                and attempt.approval_delivery != "delivered"
            ):
                attempt.approval_delivery = "delivered"
                attempt.save(
                    update_fields=["approval_delivery", "updated_at"]
                )
            return {"ok": True}
        if attempt.status not in {"active", "pending"}:
            return {"ok": True}
        query_id = data.get("id")
        evidence = {
            "reference": (
                f"pre-checkout:{query_id}"
                if isinstance(query_id, str) and query_id
                else f"pre-checkout:{attempt.reference}"
            ),
            "delivery_outcome": "unknown",
            "query_id": query_id if isinstance(query_id, str) else "",
            "telegram_update_id": data.get("telegram_update_id"),
        }
        mark_attempt_uncertainty(
            locked,
            attempt.reference,
            reason="approval_delivery_unknown",
            evidence=evidence,
        )
        return {"ok": True}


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
    if attempt.revision_id is not None:
        summary["revision_reference"] = attempt.revision.reference
    return summary


_INSTALLMENT_COPY = {
    "deposit": {
        "heading": "پرداخت پیش‌پرداخت",
        "invoice_title": "پیش‌پرداخت سفارش",
        "description_prefix": "پیش‌پرداخت سفارش",
        "label": "پیش‌پرداخت",
    },
    "final_payment": {
        "heading": "پرداخت تسویه‌حساب",
        "invoice_title": "تسویه‌حساب سفارش",
        "description_prefix": "تسویه‌حساب سفارش",
        "label": "تسویه‌حساب",
    },
}


def _checkout_view(attempt, quote, order):
    copy = _INSTALLMENT_COPY[attempt.purpose]
    lines = [
        copy["heading"],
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
            "title": copy["invoice_title"],
            "description": f"{copy['description_prefix']} {order.reference}",
            "payload": attempt.invoice_payload,
            "currency": attempt.currency,
            "amount": attempt.external_amount,
            "label": copy["label"],
        }
    else:
        result["direct_settlement"] = True
    if attempt.status == "active":
        result["buttons"] = [
            {
                "text": "لغو پرداخت",
                "action": f"pay:cancel:{attempt.reference}",
            }
        ]
    return result


def _top_up_checkout_view(attempt):
    lines = [
        "شارژ کیف پول",
        f"مبلغ کل: {attempt.amount_due} استار",
        f"اعتبار اعمال‌شده: {attempt.credit_applied} استار",
        f"مبلغ قابل پرداخت با استار تلگرام: {attempt.external_amount} استار",
    ]
    return {
        "view": "checkout",
        "purpose": "top_up",
        "message": "\n".join(lines),
        "total": attempt.amount_due,
        "funding": {
            "amount_due": attempt.amount_due,
            "credit_applied": attempt.credit_applied,
            "external_amount": attempt.external_amount,
        },
        "attempt": attempt_summary(attempt),
        "invoice": {
            "title": "شارژ کیف پول",
            "description": "شارژ کیف پول با استار تلگرام",
            "payload": attempt.invoice_payload,
            "currency": attempt.currency,
            "amount": attempt.external_amount,
            "label": "شارژ کیف پول",
        },
        "buttons": [
            {
                "text": "لغو پرداخت",
                "action": f"pay:cancel:{attempt.reference}",
            }
        ],
    }


def _release_reserved_credit(customer, attempt):
    if attempt.purpose in {"deposit", "final_payment"}:
        release_installment_credit(customer, attempt.reference)


def _expire_locked(customer, attempt):
    if (
        attempt.status != "active"
        or attempt.approved_at is not None
    ):
        return attempt
    _release_reserved_credit(customer, attempt)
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


def _start_installment(customer, order_reference, *, purpose):
    with transaction.atomic():
        locked = Customer.objects.select_for_update().get(pk=customer.pk)
        _require_reconciled_payment(locked)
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
            .filter(quote=quote, kind=purpose)
            .first()
        )
        if obligation is None:
            raise QuoteMissing()
        if obligation.status != "unpaid":
            settled = (
                PaymentAttempt.objects.filter(
                    customer=locked,
                    obligation=obligation,
                    purpose=purpose,
                    status="settled",
                )
                .order_by("-id")
                .first()
            )
            if settled is not None:
                return _order_detail_for_attempt(locked, settled)
            raise ObligationAlreadyPaid()
        if purpose == "final_payment" and order.state != "ready_for_final_payment":
            raise FinalPaymentNotReady()

        expire_due_attempts(locked)
        existing = (
            PaymentAttempt.objects.select_for_update()
            .filter(customer=locked, status__in=["active", "pending"])
            .first()
        )
        if existing is not None:
            if existing.status == "pending":
                raise ActiveAttemptExists(existing)
            if (
                existing.purpose == purpose
                and existing.obligation_id == obligation.pk
            ):
                return _checkout_view(existing, quote, order)
            raise ActiveAttemptExists(existing)

        reference = secrets.token_urlsafe(18)
        release_document = None
        release_version = None
        if purpose == "final_payment":
            release_document = _delivery_archive_for(order, lock=True)
            if release_document is None:
                raise ReleaseTargetMissing()
            release_version = order.version
        attempt = PaymentAttempt.objects.create(
            customer=locked,
            purpose=purpose,
            obligation=obligation,
            reference=reference,
            amount_due=obligation.amount,
            release_document_reference=(
                release_document.reference if release_document is not None else ""
            ),
            release_version=release_version,
            expires_at=clock_now() + PAYMENT_ATTEMPT_TTL,
        )
        reservation = reserve_installment_credit(
            locked,
            reference,
            kind=purpose,
            offering=order.offering,
            amount_due=obligation.amount,
        )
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
        if attempt.external_amount == 0:
            if purpose == "deposit":
                return _settle_deposit_locked(locked, attempt, obligation)
            return _settle_final_payment_locked(locked, attempt, obligation)
        return _checkout_view(attempt, quote, order)


def start_deposit(customer, order_reference):
    return _start_installment(customer, order_reference, purpose="deposit")


def start_final_payment(customer, order_reference):
    return _start_installment(
        customer, order_reference, purpose="final_payment"
    )


def _revision_checkout_view(attempt, revision):
    lines = [
        "پرداخت هزینه اصلاحیه",
        f"مبلغ هزینه اصلاحیه: {attempt.amount_due} استار",
        f"اعتبار اعمال‌شده: {attempt.credit_applied} استار",
        f"مبلغ قابل پرداخت با استار تلگرام: {attempt.external_amount} استار",
    ]
    result = {
        "view": "checkout",
        "purpose": "revision_fee",
        "message": "\n".join(lines),
        "total": revision.fee,
        "revision": {
            "reference": revision.reference,
            "order_reference": revision.order.reference,
            "fee": revision.fee,
            "status": revision.status,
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
            "title": "هزینه اصلاحیه",
            "description": f"هزینه اصلاحیه سفارش {revision.order.reference}",
            "payload": attempt.invoice_payload,
            "currency": attempt.currency,
            "amount": attempt.external_amount,
            "label": "هزینه اصلاحیه",
        }
    if attempt.status == "active":
        result["buttons"] = [
            {
                "text": "لغو پرداخت",
                "action": f"pay:cancel:{attempt.reference}",
            }
        ]
    return result


def start_top_up(customer, amount):
    amount = parse_top_up_amount(amount)
    with transaction.atomic():
        locked = Customer.objects.select_for_update().get(pk=customer.pk)
        _require_reconciled_payment(locked)
        expire_due_attempts(locked)
        existing = (
            PaymentAttempt.objects.select_for_update()
            .filter(customer=locked, status__in=["active", "pending"])
            .first()
        )
        if existing is not None:
            if (
                existing.status == "active"
                and existing.purpose == "top_up"
                and existing.amount_due == amount
            ):
                return _top_up_checkout_view(existing)
            raise ActiveAttemptExists(existing)
        reference = secrets.token_urlsafe(18)
        payload = secrets.token_urlsafe(24)
        while PaymentAttempt.objects.filter(invoice_payload=payload).exists():
            payload = secrets.token_urlsafe(24)
        attempt = PaymentAttempt.objects.create(
            customer=locked,
            purpose="top_up",
            obligation=None,
            reference=reference,
            invoice_payload=payload,
            amount_due=amount,
            credit_applied=0,
            external_amount=amount,
            currency="XTR",
            expires_at=clock_now() + PAYMENT_ATTEMPT_TTL,
        )
        return _top_up_checkout_view(attempt)


def _revision_fee_view(revision):
    return {
        "view": "revision_fee",
        "message": (
            "هزینه اصلاحیه با موفقیت پرداخت شد.\n"
            f"مبلغ: {revision.fee} استار\n"
            "وضعیت: در انتظار تأیید مدیر"
        ),
        "revision": {
            "reference": revision.reference,
            "order_reference": revision.order.reference,
            "fee": revision.fee,
            "status": revision.status,
            "fee_settled_at": (
                revision.fee_settled_at.isoformat()
                if revision.fee_settled_at is not None
                else None
            ),
        },
    }


def start_revision_fee(customer, revision_reference, *, amount=None):
    with transaction.atomic():
        locked = Customer.objects.select_for_update().get(pk=customer.pk)
        _require_reconciled_payment(locked)
        revision = (
            Revision.objects.select_for_update()
            .select_related("order")
            .filter(reference=revision_reference)
            .first()
        )
        if revision is None or revision.order.customer_id != locked.pk:
            raise RevisionNotFound()
        if revision.eligibility == "free" or revision.fee <= 0:
            raise RevisionFeeNotRequired()
        if revision.fee_settled_at is not None or revision.status != "awaiting_fee":
            raise RevisionFeeAlreadyPaid()
        if amount is not None and amount != revision.fee:
            raise RevisionAmountMismatch()
        expire_due_attempts(locked)
        existing = (
            PaymentAttempt.objects.select_for_update()
            .filter(customer=locked, status__in=["active", "pending"])
            .first()
        )
        if existing is not None:
            if (
                existing.status == "active"
                and existing.purpose == "revision_fee"
                and existing.revision_id == revision.pk
            ):
                return _revision_checkout_view(existing, revision)
            raise ActiveAttemptExists(existing)
        reference = secrets.token_urlsafe(18)
        payload = secrets.token_urlsafe(24)
        while PaymentAttempt.objects.filter(invoice_payload=payload).exists():
            payload = secrets.token_urlsafe(24)
        attempt = PaymentAttempt.objects.create(
            customer=locked,
            purpose="revision_fee",
            obligation=None,
            revision=revision,
            reference=reference,
            invoice_payload=payload,
            amount_due=revision.fee,
            credit_applied=0,
            external_amount=revision.fee,
            currency="XTR",
            expires_at=clock_now() + PAYMENT_ATTEMPT_TTL,
        )
        return _revision_checkout_view(attempt, revision)


def _precheckout_reject(reason):
    return {"ok": False, "reason": reason}


def _approval_identity(query_id, customer, currency, amount, payload):
    if isinstance(query_id, str) and query_id:
        return f"query:{query_id}"
    return (
        f"fields:{customer.telegram_id}:{currency}:{amount}:{payload}"
    )


def cancel_attempt(customer, attempt_reference):
    with transaction.atomic():
        locked = Customer.objects.select_for_update().get(pk=customer.pk)
        attempt = (
            PaymentAttempt.objects.select_for_update()
            .filter(customer=locked, reference=attempt_reference)
            .first()
        )
        if attempt is None:
            raise AttemptNotFound()
        if attempt.status in {"cancelled", "expired"}:
            return attempt
        if attempt.status != "active" or attempt.approved_at is not None:
            raise AttemptAlreadyApproved()
        _release_reserved_credit(locked, attempt)
        attempt.status = "cancelled"
        attempt.save(update_fields=["status", "updated_at"])
        return attempt


def expire_attempt(customer, attempt_reference):
    with transaction.atomic():
        locked = Customer.objects.select_for_update().get(pk=customer.pk)
        attempt = (
            PaymentAttempt.objects.select_for_update()
            .filter(customer=locked, reference=attempt_reference)
            .first()
        )
        if attempt is None:
            raise AttemptNotFound()
        if attempt.status in {"cancelled", "expired"}:
            return attempt
        if attempt.status != "active":
            return attempt
        if attempt.approved_at is not None:
            return attempt
        return _expire_locked(locked, attempt)


def handle_precheckout(customer, data):
    with transaction.atomic():
        locked = Customer.objects.select_for_update().get(pk=customer.pk)
        if recovery_payment_blocked(locked):
            return _precheckout_reject("payment_recovery_pending")
        payload = data.get("invoice_payload")
        currency = data.get("currency")
        amount = data.get("total_amount")
        query_id = data.get("id") or data.get("pre_checkout_query_id") or ""

        payer_id = data.get("payer_id")
        if isinstance(payer_id, bool) or (
            payer_id is not None and payer_id != locked.telegram_id
        ):
            return _precheckout_reject("payer_mismatch")
        payer = data.get("from")
        if isinstance(payer, dict):
            source_payer = payer.get("id")
            if (
                source_payer is not None
                and source_payer != locked.telegram_id
            ):
                return _precheckout_reject("payer_mismatch")

        if not isinstance(payload, str) or not payload:
            return _precheckout_reject("invalid_payload")
        attempt = (
            PaymentAttempt.objects.select_for_update()
            .filter(customer=locked, invoice_payload=payload)
            .first()
        )
        if attempt is None:
            return _precheckout_reject("invalid_payload")
        if attempt.status == "cancelled":
            return _precheckout_reject("attempt_cancelled")
        if attempt.status == "expired":
            return _precheckout_reject("attempt_expired")
        if attempt.status != "active":
            return _precheckout_reject("attempt_inactive")
        if attempt.obligation_id is not None:
            obligation = PaymentObligation.objects.select_for_update().get(
                pk=attempt.obligation_id
            )
            if obligation.status != "unpaid":
                return _precheckout_reject("obligation_already_paid")

        current = clock_now()
        if attempt.approved_at is None and current >= attempt.expires_at:
            _expire_locked(locked, attempt)
            return _precheckout_reject("attempt_expired")

        if currency != "XTR" or currency != attempt.currency:
            return _precheckout_reject("currency_mismatch")
        if isinstance(amount, bool) or not isinstance(amount, int):
            return _precheckout_reject("amount_mismatch")
        if amount <= 0 or amount != attempt.external_amount:
            return _precheckout_reject("amount_mismatch")

        identity = _approval_identity(
            query_id, locked, currency, amount, payload
        )
        if attempt.approved_at is not None:
            if attempt.approval_identity == identity:
                return {"ok": True}
            return _precheckout_reject("competing_approval")

        attempt.approved_at = current
        attempt.approval_identity = identity
        attempt.approval_evidence = {
            "query_id": query_id if isinstance(query_id, str) else "",
            "payer_id": locked.telegram_id,
            "currency": currency,
            "total_amount": amount,
            "invoice_payload": payload,
        }
        attempt.approval_delivery = "pending"
        attempt.save(
            update_fields=[
                "approved_at",
                "approval_identity",
                "approval_evidence",
                "approval_delivery",
                "updated_at",
            ]
        )
        return {"ok": True}


def _text(payload, key):
    value = payload.get(key)
    return value if isinstance(value, str) else ""


def _amount(payload):
    value = payload.get("total_amount")
    if isinstance(value, int) and not isinstance(value, bool):
        return value
    return None


def _payer_matches(customer, payload):
    payer_id = payload.get("payer_id")
    if isinstance(payer_id, bool) or (
        payer_id is not None and payer_id != customer.telegram_id
    ):
        return False
    payer = payload.get("from")
    if isinstance(payer, dict):
        source_id = payer.get("id")
        if source_id is not None and source_id != customer.telegram_id:
            return False
    return True


def _order_detail_for_attempt(customer, attempt):
    obligation = (
        PaymentObligation.objects.select_related("quote")
        .filter(pk=attempt.obligation_id)
        .first()
    )
    if obligation is None:
        return None
    order = Order.objects.filter(
        pk=obligation.quote.order_id, customer=customer
    ).first()
    if order is None:
        return None
    return order_detail(customer, order.reference)


def _resolve_attempt_cases(attempt):
    current = clock_now()
    pending_cases = PaymentReconciliationCase.objects.select_for_update().filter(
        kind="attempt_uncertain",
        attempt=attempt,
        status="pending",
    )
    for case in pending_cases:
        case.status = "resolved"
        case.resolved_at = current
        case.save(update_fields=["status", "resolved_at"])
    return current


def _settle_deposit_locked(
    customer, attempt, obligation, *, receipt_payload=None
):
    spend_installment_credit(
        customer,
        attempt.reference,
        retry_key=f"deposit-settlement:{attempt.pk}",
    )
    if receipt_payload is not None:
        PaymentReceipt.objects.create(
            customer=customer,
            obligation=obligation,
            attempt=attempt,
            purpose=attempt.purpose,
            currency=attempt.currency,
            amount=attempt.external_amount,
            credit_applied=attempt.credit_applied,
            invoice_payload=attempt.invoice_payload,
            telegram_payment_charge_id=_text(
                receipt_payload, "telegram_payment_charge_id"
            ),
            provider_payment_charge_id=_text(
                receipt_payload, "provider_payment_charge_id"
            ),
            evidence=receipt_payload,
        )
    obligation.status = "paid"
    obligation.save(update_fields=["status"])
    attempt.status = "settled"
    attempt.save(update_fields=["status", "updated_at"])
    current = _resolve_attempt_cases(attempt)
    order = Order.objects.select_for_update().get(
        pk=obligation.quote.order_id
    )
    order.state = "awaiting_review"
    order.save(update_fields=["state"])
    close_invitation_eligibility(customer, at=current)
    return order_detail(customer, order.reference)


def _delivery_archive_for(order, *, lock=False):
    files = FileReference.objects.filter(
        order=order,
        available=True,
        purpose__in=DELIVERY_ARCHIVE_PURPOSES,
        revision__isnull=True,
    ).order_by("-id")
    if lock:
        files = files.select_for_update()
    return files.first()


def _settle_final_payment_locked(
    customer, attempt, obligation, *, receipt_payload=None
):
    spend_installment_credit(
        customer,
        attempt.reference,
        retry_key=f"final-payment-settlement:{attempt.pk}",
    )
    if receipt_payload is not None:
        PaymentReceipt.objects.create(
            customer=customer,
            obligation=obligation,
            attempt=attempt,
            purpose=attempt.purpose,
            currency=attempt.currency,
            amount=attempt.external_amount,
            credit_applied=attempt.credit_applied,
            invoice_payload=attempt.invoice_payload,
            telegram_payment_charge_id=_text(
                receipt_payload, "telegram_payment_charge_id"
            ),
            provider_payment_charge_id=_text(
                receipt_payload, "provider_payment_charge_id"
            ),
            evidence=receipt_payload,
        )
    obligation.status = "paid"
    obligation.save(update_fields=["status"])
    attempt.status = "settled"
    attempt.save(update_fields=["status", "updated_at"])
    _resolve_attempt_cases(attempt)
    order = Order.objects.select_for_update().get(
        pk=obligation.quote.order_id
    )
    order.state = "paid_awaiting_delivery"
    order.save(update_fields=["state"])
    record_final_payment_reward(order, obligation)
    release_reference = attempt.release_document_reference
    release_version = attempt.release_version or order.version
    if not release_reference:
        archive = _delivery_archive_for(order)
        release_reference = archive.reference if archive is not None else ""
    deliverable = bool(release_reference) and FileReference.objects.filter(
        order=order,
        reference=release_reference,
        available=True,
        purpose__in=DELIVERY_ARCHIVE_PURPOSES,
        revision__isnull=True,
    ).exists()
    payload = {
        "order_reference": order.reference,
        "telegram_id": customer.telegram_id,
    }
    if release_reference:
        payload["document_reference"] = release_reference
    work = commit_obligation(
        work_type="file_release",
        effect_key=f"release:{order.reference}:v{release_version}",
        target_version=release_version,
        payload=payload,
    )
    if not deliverable or order.version != release_version:
        work.failure_reason = (
            "release_archive_unavailable"
            if not deliverable
            else "release_version_changed"
        )
        work.save(update_fields=["failure_reason"])
    return order_detail(customer, order.reference)


def _settle_revision_fee_locked(
    customer, attempt, revision, *, receipt_payload=None
):
    if receipt_payload is not None:
        PaymentReceipt.objects.create(
            customer=customer,
            obligation=None,
            attempt=attempt,
            purpose=attempt.purpose,
            currency=attempt.currency,
            amount=attempt.external_amount,
            credit_applied=attempt.credit_applied,
            invoice_payload=attempt.invoice_payload,
            telegram_payment_charge_id=_text(
                receipt_payload, "telegram_payment_charge_id"
            ),
            provider_payment_charge_id=_text(
                receipt_payload, "provider_payment_charge_id"
            ),
            evidence=receipt_payload,
        )
    revision.status = "awaiting_confirmation"
    revision.fee_settled_at = clock_now()
    revision.save(update_fields=["status", "fee_settled_at"])
    attempt.status = "settled"
    attempt.save(update_fields=["status", "updated_at"])
    _resolve_attempt_cases(attempt)
    return _revision_fee_view(revision)


def _settle_top_up_locked(customer, attempt, receipt_payload):
    receipt = PaymentReceipt.objects.create(
        customer=customer,
        obligation=None,
        attempt=attempt,
        purpose=attempt.purpose,
        currency=attempt.currency,
        amount=attempt.external_amount,
        credit_applied=attempt.credit_applied,
        invoice_payload=attempt.invoice_payload,
        telegram_payment_charge_id=_text(
            receipt_payload, "telegram_payment_charge_id"
        ),
        provider_payment_charge_id=_text(
            receipt_payload, "provider_payment_charge_id"
        ),
        evidence=receipt_payload,
    )
    grant_credit(
        customer,
        attempt.external_amount,
        source_reference=f"top-up-receipt:{receipt.pk}",
        offering_scope=[],
    )
    attempt.status = "settled"
    attempt.save(update_fields=["status", "updated_at"])
    _resolve_attempt_cases(attempt)
    view = wallet_view(customer)
    view["message"] = f"کیف پول با موفقیت شارژ شد.\n\n{view['message']}"
    return view


def _evidence_fingerprint(customer, payload):
    normalized = {
        key: value
        for key, value in payload.items()
        if key not in _TRANSPORT_EVIDENCE_KEYS
    }
    normalized["customer_id"] = customer.pk
    return _fingerprint(normalized)


def _record_evidence_case(
    customer,
    payload,
    event,
    *,
    kind,
    reason,
    attempt=None,
    obligation=None,
    receipt=None,
):
    charge_id = _text(payload, "telegram_payment_charge_id")
    amount = _amount(payload)
    if amount is None and attempt is not None:
        amount = attempt.external_amount
    return _record_case(
        customer=customer,
        kind=kind,
        reason=reason,
        fingerprint=_evidence_fingerprint(customer, payload),
        evidence=payload,
        attempt=attempt,
        obligation=obligation,
        receipt=receipt,
        event=event,
        purpose=attempt.purpose if attempt is not None else "",
        amount=amount,
        currency=_text(payload, "currency")
        or (attempt.currency if attempt is not None else ""),
        invoice_payload=_text(payload, "invoice_payload")
        or (
            attempt.invoice_payload
            if attempt is not None and attempt.invoice_payload
            else ""
        ),
        telegram_payment_charge_id=charge_id,
    )


def _receipt_matches_evidence(receipt, customer, payload):
    if receipt.customer_id != customer.pk:
        return False
    if not _payer_matches(customer, payload):
        return False
    if _text(payload, "invoice_payload") != receipt.invoice_payload:
        return False
    if _text(payload, "currency") != receipt.currency:
        return False
    if _amount(payload) != receipt.amount:
        return False
    provider = _text(payload, "provider_payment_charge_id")
    if (
        provider
        and receipt.provider_payment_charge_id
        and provider != receipt.provider_payment_charge_id
    ):
        return False
    return True


def handle_successful_payment(customer, evidence, *, recovery=False):
    payload = dict(evidence)
    with transaction.atomic():
        locked = Customer.objects.select_for_update().get(pk=customer.pk)
        event = record_event(locked, "successful_payment", payload)
        charge_id = _text(payload, "telegram_payment_charge_id")
        invoice_payload = _text(payload, "invoice_payload")
        attempt = None
        if invoice_payload:
            attempt = (
                PaymentAttempt.objects.select_for_update()
                .filter(invoice_payload=invoice_payload)
                .first()
            )
        if not charge_id.strip():
            _record_evidence_case(
                locked,
                payload,
                event,
                kind="unmatched_payment",
                reason="missing_charge_id",
                attempt=attempt,
            )
            return None
        existing = (
            PaymentReceipt.objects.select_for_update()
            .filter(telegram_payment_charge_id=charge_id)
            .first()
        )
        if existing is not None:
            if _receipt_matches_evidence(existing, locked, payload):
                if existing.purpose == "top_up":
                    return wallet_view(locked)
                if existing.purpose == "revision_fee":
                    return _revision_fee_view(existing.attempt.revision)
                return _order_detail_for_attempt(locked, existing.attempt)
            _record_evidence_case(
                locked,
                payload,
                event,
                kind="conflicting_payment",
                reason="charge_conflict",
                attempt=existing.attempt,
                obligation=existing.obligation,
                receipt=existing,
            )
            return None
        if not recovery and recovery_payment_blocked(locked, charge_id=charge_id):
            return None
        if attempt is None:
            _record_evidence_case(
                locked,
                payload,
                event,
                kind="unmatched_payment",
                reason="payload_mismatch",
            )
            return None
        if attempt.customer_id != locked.pk or not _payer_matches(
            locked, payload
        ):
            _record_evidence_case(
                locked,
                payload,
                event,
                kind="unmatched_payment",
                reason="payer_mismatch",
                attempt=attempt,
            )
            return None
        if attempt.purpose not in {
            "deposit",
            "final_payment",
            "top_up",
            "revision_fee",
        }:
            _record_evidence_case(
                locked,
                payload,
                event,
                kind="unmatched_payment",
                reason="unsupported_purpose",
                attempt=attempt,
            )
            return None
        if attempt.approved_at is None or attempt.external_amount <= 0:
            _record_evidence_case(
                locked,
                payload,
                event,
                kind="unmatched_payment",
                reason="attempt_not_approved",
                attempt=attempt,
            )
            return None
        currency = _text(payload, "currency")
        amount = _amount(payload)
        if currency != "XTR" or currency != attempt.currency:
            _record_evidence_case(
                locked,
                payload,
                event,
                kind="unmatched_payment",
                reason="currency_mismatch",
                attempt=attempt,
            )
            return None
        if amount != attempt.external_amount:
            _record_evidence_case(
                locked,
                payload,
                event,
                kind="unmatched_payment",
                reason="amount_mismatch",
                attempt=attempt,
            )
            return None
        if attempt.purpose == "top_up":
            accepted = (
                PaymentReceipt.objects.select_for_update()
                .filter(attempt=attempt)
                .first()
            )
            if accepted is not None or attempt.status == "settled":
                _record_evidence_case(
                    locked,
                    payload,
                    event,
                    kind="conflicting_payment",
                    reason="attempt_already_settled",
                    attempt=attempt,
                    receipt=accepted,
                )
                return None
            if attempt.status not in {"active", "pending"}:
                return None
            return _settle_top_up_locked(locked, attempt, payload)
        if attempt.purpose == "revision_fee":
            accepted = (
                PaymentReceipt.objects.select_for_update()
                .filter(attempt=attempt)
                .first()
            )
            revision = (
                Revision.objects.select_for_update()
                .select_related("order")
                .filter(pk=attempt.revision_id)
                .first()
            )
            if revision is None:
                _record_evidence_case(
                    locked,
                    payload,
                    event,
                    kind="unmatched_payment",
                    reason="payload_mismatch",
                    attempt=attempt,
                )
                return None
            if (
                accepted is not None
                or attempt.status == "settled"
                or revision.fee_settled_at is not None
                or revision.status != "awaiting_fee"
            ):
                _record_evidence_case(
                    locked,
                    payload,
                    event,
                    kind="conflicting_payment",
                    reason="revision_fee_already_settled",
                    attempt=attempt,
                    receipt=accepted,
                )
                return None
            if attempt.status not in {"active", "pending"}:
                return None
            return _settle_revision_fee_locked(
                locked, attempt, revision, receipt_payload=payload
            )
        obligation = PaymentObligation.objects.select_for_update().get(
            pk=attempt.obligation_id
        )
        if obligation.status != "unpaid":
            accepted = (
                PaymentReceipt.objects.select_for_update()
                .filter(obligation=obligation)
                .first()
            )
            _record_evidence_case(
                locked,
                payload,
                event,
                kind="conflicting_payment",
                reason="obligation_already_settled",
                attempt=attempt,
                obligation=obligation,
                receipt=accepted,
            )
            return None
        if attempt.status not in {"active", "pending"}:
            return None
        if attempt.purpose == "final_payment":
            return _settle_final_payment_locked(
                locked, attempt, obligation, receipt_payload=payload
            )
        return _settle_deposit_locked(
            locked, attempt, obligation, receipt_payload=payload
        )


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
