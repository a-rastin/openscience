import os

import pytest

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "openscience.test_settings")

import django

django.setup()

from django.db import IntegrityError, transaction  # noqa: E402
from django.db.models import ProtectedError  # noqa: E402

from access.models import Customer  # noqa: E402
from orders.models import Order  # noqa: E402
from payments.models import PaymentObligation  # noqa: E402
from quotes.models import Quote  # noqa: E402


@pytest.mark.django_db
def test_database_enforces_one_quote_per_order_and_one_obligation_kind_per_quote():
    customer = Customer.objects.create(telegram_id=930556)
    order = Order.objects.create(
        customer=customer,
        reference="opaque-order-930556-constraints",
        title="پروپوزال قیدها",
        offering="thesis_proposal",
        intake_completed=True,
    )
    quote = Quote.objects.create(
        order=order,
        option="standard",
        total=700,
        duration=7,
    )

    with pytest.raises(IntegrityError):
        with transaction.atomic():
            Quote.objects.create(
                order=order,
                option="rush",
                total=850,
                duration=3,
            )

    PaymentObligation.objects.create(
        quote=quote,
        kind="deposit",
        amount=350,
    )
    with pytest.raises(IntegrityError):
        with transaction.atomic():
            PaymentObligation.objects.create(
                quote=quote,
                kind="deposit",
                amount=350,
            )

    with pytest.raises(ProtectedError):
        order.delete()
    assert Quote.objects.filter(pk=quote.pk).exists()
    assert PaymentObligation.objects.filter(quote=quote).count() == 1
