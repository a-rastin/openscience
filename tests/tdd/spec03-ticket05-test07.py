import os

import pytest

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "openscience.test_settings")

import django

django.setup()

from access.models import Customer  # noqa: E402
from orders.models import Order  # noqa: E402
from payments.models import PaymentObligation  # noqa: E402
from quotes.models import Quote  # noqa: E402


@pytest.mark.django_db
def test_quote_terms_and_obligation_amounts_cannot_be_rewritten():
    customer = Customer.objects.create(telegram_id=930557)
    order = Order.objects.create(
        customer=customer,
        reference="opaque-order-930557-fixed",
        title="پروپوزال ثابت",
        offering="thesis_proposal",
        intake_completed=True,
    )
    quote = Quote.objects.create(
        order=order,
        option="standard",
        total=700,
        duration=7,
    )
    obligation = PaymentObligation.objects.create(
        quote=quote,
        kind="deposit",
        amount=350,
    )

    quote.total = 701
    with pytest.raises(ValueError):
        quote.save()
    quote.refresh_from_db()
    assert quote.total == 700

    obligation.amount = 351
    with pytest.raises(ValueError):
        obligation.save()
    obligation.refresh_from_db()
    assert obligation.amount == 350
