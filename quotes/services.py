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
        rate = None
        if order.degree_id is not None:
            rate = Rate.objects.filter(
                offering__key=order.offering, degree_id=order.degree_id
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
        PriceOffer.objects.select_related("order")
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
    return {
        "view": "price_offer",
        "message": "\n".join(["پیشنهاد قیمت", offering_title]),
        "price_offer": {
            "reference": offer.reference,
            "order_reference": order.reference,
        },
    }
