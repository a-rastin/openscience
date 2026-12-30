import os

import pytest

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "openscience.test_settings")

import django

django.setup()

from access.models import Customer, MutationRetry  # noqa: E402
from catalog.models import Degree  # noqa: E402
from orders.models import Order  # noqa: E402
from payments.models import PaymentObligation  # noqa: E402
from quotes.models import Quote  # noqa: E402
from quotes.services import present_price_offer, select_price_offer  # noqa: E402


@pytest.mark.django_db
def test_second_obligation_failure_rolls_back_selection_and_allows_retry(monkeypatch):
    customer = Customer.objects.create(telegram_id=930554)
    order = Order.objects.create(
        customer=customer,
        reference="opaque-order-930554-rollback",
        title="پروپوزال بازگشت",
        offering="thesis_proposal",
        degree=Degree.objects.get(key="masters"),
        intake_completed=True,
    )
    presented = present_price_offer(customer, order.reference)
    offer_reference = presented["price_offer"]["reference"]
    retry_key = "retry-930554-rollback"

    original_save = PaymentObligation.save
    calls = 0

    def fail_on_second_obligation(self, *args, **kwargs):
        nonlocal calls
        calls += 1
        if calls == 2:
            raise RuntimeError("obligation write failed")
        return original_save(self, *args, **kwargs)

    monkeypatch.setattr(PaymentObligation, "save", fail_on_second_obligation)

    with pytest.raises(RuntimeError, match="obligation write failed"):
        select_price_offer(
            customer,
            offer_reference,
            "rush",
            retry_key=retry_key,
        )

    assert Quote.objects.count() == 0
    assert PaymentObligation.objects.count() == 0
    assert not MutationRetry.objects.filter(retry_key=retry_key).exists()
    order.refresh_from_db()
    assert order.state == "awaiting_selection"

    monkeypatch.setattr(PaymentObligation, "save", original_save)
    selected = select_price_offer(
        customer,
        offer_reference,
        "rush",
        retry_key=retry_key,
    )

    assert selected["quote"] == {
        "order_reference": order.reference,
        "option": "rush",
        "total": 850,
        "duration": 3,
        "deposit": 425,
        "final_payment": 425,
    }
    quote = Quote.objects.get(order=order)
    assert (quote.option, quote.total, quote.duration) == ("rush", 850, 3)
    assert sorted(
        PaymentObligation.objects.filter(quote=quote).values_list(
            "kind", "amount", "status"
        )
    ) == [
        ("deposit", 425, "unpaid"),
        ("final_payment", 425, "unpaid"),
    ]
    order.refresh_from_db()
    assert order.state == "awaiting_deposit"
