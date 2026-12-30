import secrets

from django.db import transaction

from catalog.models import Offering, Rate
from orders.models import Order
from orders.services import intake_is_complete
from quotes.models import PriceOffer


class IntakeIncomplete(Exception):
    pass


class RateUnavailable(Exception):
    pass


class PriceOfferNotFound(Exception):
    pass


def present_price_offer(customer, order_reference):
    with transaction.atomic():
        order = (
            Order.objects.select_for_update()
            .filter(customer=customer, reference=order_reference)
            .first()
        )
        if order is None:
            raise PriceOfferNotFound()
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
