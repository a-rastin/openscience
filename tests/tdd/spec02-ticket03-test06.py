import os

import pytest

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "openscience.test_settings")

import django

django.setup()

from django.db import IntegrityError, transaction  # noqa: E402

from access.models import Customer  # noqa: E402
from payments.models import PaymentEvent  # noqa: E402


def event(customer, kind, charge_id):
    return PaymentEvent.objects.create(
        customer=customer,
        kind=kind,
        telegram_payment_charge_id=charge_id,
        payload={"telegram_payment_charge_id": charge_id},
    )


@pytest.mark.django_db
def test_payment_event_charge_id_is_unique_per_kind_and_ignores_empty_identifiers():
    customer = Customer.objects.create(telegram_id=830306)
    event(customer, "successful_payment", "charge-830306")

    with pytest.raises(IntegrityError):
        with transaction.atomic():
            event(customer, "successful_payment", "charge-830306")

    event(customer, "refund_request", "charge-830306")
    event(customer, "successful_payment", "charge-830306-b")
    event(customer, "successful_payment", "")
    event(customer, "successful_payment", "")

    assert PaymentEvent.objects.filter(
        telegram_payment_charge_id="charge-830306"
    ).count() == 2
    assert PaymentEvent.objects.filter(
        telegram_payment_charge_id="charge-830306-b"
    ).count() == 1
    assert PaymentEvent.objects.filter(telegram_payment_charge_id="").count() == 2
