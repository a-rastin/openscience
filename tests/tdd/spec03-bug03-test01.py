import os

import pytest

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "openscience.test_settings")

import django

django.setup()

from access.models import Customer  # noqa: E402
from catalog.models import Degree  # noqa: E402
from orders.models import Order  # noqa: E402
from quotes.models import PriceOffer  # noqa: E402
from quotes.services import SelectionUnavailable, present_price_offer  # noqa: E402


@pytest.mark.django_db
@pytest.mark.parametrize(
    "state", ["awaiting_deposit", "accepted", "delivered"]
)
def test_present_price_offer_rejects_orders_beyond_awaiting_selection(state):
    customer = Customer.objects.create(telegram_id=930603)
    degree = Degree.objects.get(key="masters")
    order = Order.objects.create(
        customer=customer,
        reference=f"opaque-order-930603-{state}",
        title="سفارش قیمت‌گذاری‌شده",
        offering="thesis_proposal",
        state=state,
        intake_completed=True,
        degree=degree,
    )
    offer_count = PriceOffer.objects.count()

    with pytest.raises(SelectionUnavailable):
        present_price_offer(customer, order.reference)

    assert PriceOffer.objects.count() == offer_count
    order.refresh_from_db()
    assert order.state == state


@pytest.mark.django_db
def test_present_price_offer_allows_awaiting_selection_order():
    customer = Customer.objects.create(telegram_id=930604)
    degree = Degree.objects.get(key="masters")
    order = Order.objects.create(
        customer=customer,
        reference="opaque-order-930604-selection",
        title="سفارش در انتظار انتخاب",
        offering="thesis_proposal",
        state="awaiting_selection",
        intake_completed=True,
        degree=degree,
    )

    result = present_price_offer(customer, order.reference)

    assert result["view"] == "price_offer"
    assert result["price_offer"]["order_reference"] == order.reference
    order.refresh_from_db()
    assert order.state == "awaiting_selection"
