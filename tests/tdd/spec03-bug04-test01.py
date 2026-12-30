import os

import pytest

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "openscience.test_settings")

import django

django.setup()

from django.db import IntegrityError, transaction  # noqa: E402

from access.models import Customer  # noqa: E402
from orders.models import Order  # noqa: E402
from payments.models import PaymentObligation  # noqa: E402
from quotes.models import Quote  # noqa: E402


def make_quote(telegram_id):
    customer = Customer.objects.create(telegram_id=telegram_id)
    order = Order.objects.create(
        customer=customer,
        reference=f"opaque-order-{telegram_id}-immutable",
        title="پروپوزال تغییرناپذیر",
        offering="thesis_proposal",
        intake_completed=True,
    )
    return Quote.objects.create(
        order=order,
        option="standard",
        total=700,
        duration=7,
    )


@pytest.mark.django_db
def test_quote_rejects_queryset_update_bulk_update_and_delete():
    quote = make_quote(930604)

    with pytest.raises(IntegrityError):
        with transaction.atomic():
            Quote.objects.filter(pk=quote.pk).update(total=999)
    quote.refresh_from_db()
    assert (quote.option, quote.total, quote.duration) == ("standard", 700, 7)

    quote.total = 999
    with pytest.raises(IntegrityError):
        with transaction.atomic():
            Quote.objects.bulk_update([quote], ["total"])
    quote.refresh_from_db()
    assert quote.total == 700

    with pytest.raises(IntegrityError):
        with transaction.atomic():
            quote.delete()
    assert Quote.objects.filter(pk=quote.pk).exists()


@pytest.mark.django_db
def test_obligation_rejects_financial_updates_bulk_updates_and_delete():
    quote = make_quote(930605)
    obligation = PaymentObligation.objects.create(
        quote=quote,
        kind="deposit",
        amount=350,
    )

    with pytest.raises(IntegrityError):
        with transaction.atomic():
            PaymentObligation.objects.filter(pk=obligation.pk).update(amount=100)
    obligation.refresh_from_db()
    assert (obligation.quote_id, obligation.kind, obligation.amount) == (
        quote.pk,
        "deposit",
        350,
    )

    obligation.amount = 100
    with pytest.raises(IntegrityError):
        with transaction.atomic():
            PaymentObligation.objects.bulk_update([obligation], ["amount"])
    obligation.refresh_from_db()
    assert obligation.amount == 350

    with pytest.raises(IntegrityError):
        with transaction.atomic():
            obligation.delete()
    assert PaymentObligation.objects.filter(pk=obligation.pk).exists()


@pytest.mark.django_db
def test_obligation_status_remains_updateable():
    quote = make_quote(930606)
    obligation = PaymentObligation.objects.create(
        quote=quote,
        kind="deposit",
        amount=350,
    )

    PaymentObligation.objects.filter(pk=obligation.pk).update(status="paid")
    obligation.refresh_from_db()
    assert obligation.status == "paid"
    assert obligation.amount == 350

    obligation.status = "refunded"
    obligation.save()
    obligation.refresh_from_db()
    assert obligation.status == "refunded"
