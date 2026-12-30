import os

import pytest

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "openscience.test_settings")

import django

django.setup()

from access.models import Customer  # noqa: E402
from orders.models import Order  # noqa: E402
from orders.services import order_detail  # noqa: E402


@pytest.mark.django_db
def test_awaiting_selection_order_shows_deposit_unpaid():
    customer = Customer.objects.create(telegram_id=930601)
    order = Order.objects.create(
        customer=customer,
        reference="opaque-order-930601-selection",
        title="پروپوزال در انتظار انتخاب",
        offering="thesis_proposal",
        state="awaiting_selection",
    )

    detail = order_detail(customer, order.reference)

    assert detail is not None
    assert "وضعیت: در انتظار انتخاب" in detail["message"]
    assert "پیش‌پرداخت: پرداخت‌نشده" in detail["message"]
    assert "تسویه‌حساب: پرداخت‌نشده" in detail["message"]


@pytest.mark.django_db
def test_awaiting_deposit_order_shows_deposit_unpaid():
    customer = Customer.objects.create(telegram_id=930602)
    order = Order.objects.create(
        customer=customer,
        reference="opaque-order-930602-deposit",
        title="پروپوزال در انتظار پیش‌پرداخت",
        offering="thesis_proposal",
        state="awaiting_deposit",
    )

    detail = order_detail(customer, order.reference)

    assert detail is not None
    assert "پیش‌پرداخت: پرداخت‌نشده" in detail["message"]
