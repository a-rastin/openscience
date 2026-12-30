import secrets

from django.db import IntegrityError, transaction

from access.models import MutationRetry
from catalog.models import Offering, Rate
from orders.models import Order
from orders.services import intake_is_complete
from payments.models import PaymentObligation
from quotes.models import PriceOffer, Quote


class IntakeIncomplete(Exception):
    pass


class RateUnavailable(Exception):
    pass


class PriceOfferNotFound(Exception):
    pass


class InvalidSelection(Exception):
    pass


class SelectionUnavailable(Exception):
    pass


class RetryKeyConflict(Exception):
    pass


CURRENT_TERMS_FIELDS = (
    "standard_total",
    "standard_days",
    "rush_total",
    "rush_days",
)


def _current_terms(rate):
    return {
        "standard_total": rate.base_price,
        "standard_days": rate.standard_days,
        "rush_total": rate.base_price + rate.rush_surcharge,
        "rush_days": rate.rush_days,
    }


def present_price_offer(customer, order_reference):
    with transaction.atomic():
        order = (
            Order.objects.select_for_update()
            .filter(customer=customer, reference=order_reference)
            .first()
        )
        if order is None:
            raise PriceOfferNotFound()
        if order.state not in {"intake", "awaiting_selection"}:
            raise SelectionUnavailable()
        if not intake_is_complete(order):
            raise IntakeIncomplete()
        if order.degree_id is not None:
            rate = Rate.objects.filter(
                offering__key=order.offering, degree_id=order.degree_id
            ).first()
        else:
            rate = Rate.objects.filter(
                offering__key=order.offering, degree__isnull=True
            ).first()
        if rate is None:
            raise RateUnavailable()
        offer = PriceOffer.objects.create(
            order=order,
            reference=secrets.token_urlsafe(16),
            standard_total=rate.base_price,
            standard_days=rate.standard_days,
            rush_total=rate.base_price + rate.rush_surcharge,
            rush_days=rate.rush_days,
        )
        if order.state == "intake":
            order.state = "awaiting_selection"
            order.save(update_fields=["state"])
    return price_offer_view(customer, offer.reference)


def select_price_offer(
    customer,
    reference,
    choice,
    *,
    order_reference=None,
    price_offer_reference=None,
    retry_key=None,
):
    mutation_input = {"reference": reference, "choice": choice}
    if order_reference is not None:
        mutation_input["order_reference"] = order_reference
    if price_offer_reference is not None:
        mutation_input["price_offer_reference"] = price_offer_reference
    try:
        with transaction.atomic():
            offer = (
                PriceOffer.objects.select_related("order")
                .filter(reference=reference, order__customer=customer)
                .first()
            )
            if offer is None:
                raise PriceOfferNotFound()
            if (
                order_reference is not None
                and order_reference != offer.order.reference
            ):
                raise PriceOfferNotFound()
            if (
                price_offer_reference is not None
                and price_offer_reference != offer.reference
            ):
                raise PriceOfferNotFound()
            order = Order.objects.select_for_update().get(pk=offer.order_id)
            if retry_key is not None:
                existing = MutationRetry.objects.filter(
                    customer=customer,
                    action="select_price_offer",
                    retry_key=retry_key,
                ).first()
                if existing is not None:
                    if existing.input != mutation_input:
                        raise RetryKeyConflict()
                    return existing.result
            if choice not in {"standard", "rush"}:
                raise InvalidSelection()
            if order.state != "awaiting_selection":
                raise SelectionUnavailable()
            if not intake_is_complete(order):
                raise SelectionUnavailable()
            if order.degree_id is not None:
                rate = (
                    Rate.objects.select_for_update()
                    .filter(
                        offering__key=order.offering,
                        degree_id=order.degree_id,
                    )
                    .first()
                )
            else:
                rate = (
                    Rate.objects.select_for_update()
                    .filter(
                        offering__key=order.offering,
                        degree__isnull=True,
                    )
                    .first()
                )
            if rate is None:
                raise RateUnavailable()
            current = _current_terms(rate)
            if any(
                getattr(offer, field) != current[field]
                for field in CURRENT_TERMS_FIELDS
            ):
                replacement = PriceOffer.objects.create(
                    order=order,
                    reference=secrets.token_urlsafe(16),
                    **current,
                )
                result = price_offer_view(customer, replacement.reference)
                if retry_key is not None:
                    MutationRetry.objects.create(
                        customer=customer,
                        action="select_price_offer",
                        retry_key=retry_key,
                        input=mutation_input,
                        result=result,
                        result_status=200,
                        pending_work_ids=[],
                    )
                return result
            if choice == "standard":
                option_label = "عادی"
                total = offer.standard_total
                duration = offer.standard_days
            else:
                option_label = "فوری"
                total = offer.rush_total
                duration = offer.rush_days
            deposit = (total + 1) // 2
            final_payment = total - deposit
            quote = Quote.objects.create(
                order=order,
                option=choice,
                total=total,
                duration=duration,
            )
            PaymentObligation.objects.create(
                quote=quote,
                kind="deposit",
                amount=deposit,
            )
            PaymentObligation.objects.create(
                quote=quote,
                kind="final_payment",
                amount=final_payment,
            )
            order.state = "awaiting_deposit"
            order.save(update_fields=["state"])
            result = {
                "view": "quote",
                "message": "\n".join(
                    [
                        "قیمت قطعی سفارش ثبت شد.",
                        f"گزینه: {option_label}",
                        f"مبلغ قطعی: {total} استار",
                        f"مدت تحویل: {duration} روز",
                        f"پیش‌پرداخت: {deposit} استار",
                        f"تسویه‌حساب: {final_payment} استار",
                    ]
                ),
                "quote": {
                    "order_reference": order.reference,
                    "option": choice,
                    "total": total,
                    "duration": duration,
                    "deposit": deposit,
                    "final_payment": final_payment,
                },
            }
            if retry_key is not None:
                MutationRetry.objects.create(
                    customer=customer,
                    action="select_price_offer",
                    retry_key=retry_key,
                    input=mutation_input,
                    result=result,
                    result_status=200,
                    pending_work_ids=[],
                )
            return result
    except IntegrityError:
        if retry_key is None:
            raise
        existing = MutationRetry.objects.filter(
            customer=customer,
            action="select_price_offer",
            retry_key=retry_key,
        ).first()
        if existing is None:
            raise
        if existing.input != mutation_input:
            raise RetryKeyConflict()
        return existing.result


def price_offer_view(customer, reference):
    offer = (
        PriceOffer.objects.select_related("order", "order__degree")
        .filter(reference=reference, order__customer=customer)
        .first()
    )
    if offer is None:
        raise PriceOfferNotFound()
    order = offer.order
    offering_title = (
        Offering.objects.filter(key=order.offering)
        .values_list("title", flat=True)
        .first()
        or order.offering
    )
    lines = ["پیشنهاد قیمت", offering_title]
    if order.degree is not None:
        lines.append(f"مقطع: {order.degree.title}")
    lines.append(
        f"عادی: {offer.standard_total:,} استار در {offer.standard_days} روز"
    )
    lines.append(
        f"فوری: {offer.rush_total:,} استار در {offer.rush_days} روز"
    )
    return {
        "view": "price_offer",
        "message": "\n".join(lines),
        "price_offer": {
            "reference": offer.reference,
            "order_reference": order.reference,
            "standard": {
                "total": offer.standard_total,
                "days": offer.standard_days,
            },
            "rush": {
                "total": offer.rush_total,
                "days": offer.rush_days,
            },
        },
        "buttons": [
            {
                "text": "انتخاب عادی",
                "action": f"select:{offer.reference}:standard",
            },
            {
                "text": "انتخاب فوری",
                "action": f"select:{offer.reference}:rush",
            },
        ],
    }
