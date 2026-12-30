import datetime

import pytest

from access.models import Customer
from orders.models import FileReference, Order
from payments.models import PaymentAttempt, PaymentObligation
from payments.services import CheckoutUnavailable, start_final_payment
from quotes.models import Quote
from wallet.models import WalletReservation


def make_ready_order(telegram_id, *, version=4):
    customer = Customer.objects.create(
        telegram_id=telegram_id, display_name=f"مشتری {telegram_id}"
    )
    order = Order.objects.create(
        customer=customer,
        reference=f"opaque-order-{telegram_id}",
        title="پروپوزال",
        researcher_name="پژوهشگر",
        offering="thesis_proposal",
        state="ready_for_final_payment",
        intake_completed=True,
        version=version,
    )
    quote = Quote.objects.create(
        order=order, option="rush", total=850, duration=3
    )
    PaymentObligation.objects.create(
        quote=quote, kind="deposit", amount=425, status="paid"
    )
    PaymentObligation.objects.create(
        quote=quote, kind="final_payment", amount=425, status="unpaid"
    )
    return customer, order


@pytest.mark.django_db
def test_final_payment_checkout_requires_an_available_explicit_delivery_archive():
    customer, order = make_ready_order(960831)
    FileReference.objects.create(
        order=order,
        reference="archive-960831",
        purpose="archive",
        available=False,
    )
    FileReference.objects.create(
        order=order,
        reference="comments-960831",
        purpose="comments",
        available=True,
    )
    FileReference.objects.create(
        order=order,
        reference="source-960831",
        purpose="source",
        available=True,
    )

    with pytest.raises(CheckoutUnavailable) as error:
        start_final_payment(customer, order.reference)
    assert type(error.value).__name__ == "ReleaseTargetMissing"
    assert PaymentAttempt.objects.count() == 0
    assert WalletReservation.objects.count() == 0
    order.refresh_from_db()
    assert order.state == "ready_for_final_payment"

    archive = FileReference.objects.create(
        order=order,
        reference="archive-ready-960831",
        purpose="archive",
        available=True,
    )
    started = start_final_payment(customer, order.reference)
    assert started["view"] == "checkout"
    attempt = PaymentAttempt.objects.get(customer=customer)
    assert attempt.release_document_reference == archive.reference
    assert attempt.release_version == order.version
