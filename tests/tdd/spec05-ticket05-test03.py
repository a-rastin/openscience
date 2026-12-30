import os

import pytest

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "openscience.test_settings")

import django

django.setup()

from access.models import Customer  # noqa: E402
from orders.models import Order  # noqa: E402
from payments.models import PaymentObligation  # noqa: E402
from quotes.models import Quote  # noqa: E402
from wallet.models import WalletAllocation, WalletReservation  # noqa: E402
from wallet.services import (  # noqa: E402
    InvalidReservation,
    WalletBalance,
    grant_credit,
    reserve_installment_credit,
    wallet_balance,
)


@pytest.mark.django_db
def test_installment_reservation_caps_credit_returns_remainder_and_preserves_quote():
    order = Order.objects.create(
        customer=Customer.objects.create(
            telegram_id=95050301, display_name="مشتری 95050301"
        ),
        reference="order-95050301",
        title="عنوان",
        offering="thesis_proposal",
    )
    quote = Quote.objects.create(
        order=order, option="rush", total=850, duration=3
    )
    deposit = PaymentObligation.objects.create(
        quote=quote, kind="deposit", amount=425
    )
    final_payment = PaymentObligation.objects.create(
        quote=quote, kind="final_payment", amount=425
    )
    customer = order.customer
    grant_credit(
        customer, 100, source_reference="discount:ELIGIBLE100", offering_scope=[]
    )

    partial = reserve_installment_credit(
        customer,
        "attempt-95050301-partial",
        kind=deposit.kind,
        offering=order.offering,
        amount_due=deposit.amount,
    )

    assert partial.credit_applied == 100
    assert partial.stars_due == 325
    assert [item.amount for item in partial.allocations] == [100]
    assert wallet_balance(customer) == WalletBalance(available=0, allocated=100)
    quote.refresh_from_db()
    deposit.refresh_from_db()
    final_payment.refresh_from_db()
    assert (quote.total, quote.option, quote.duration) == (850, "rush", 3)
    assert (deposit.amount, deposit.kind) == (425, "deposit")
    assert (final_payment.amount, final_payment.kind) == (425, "final_payment")

    proposal_customer = Customer.objects.create(
        telegram_id=95050302, display_name="مشتری 95050302"
    )
    grant_credit(
        proposal_customer,
        100,
        source_reference="discount:THESIS100",
        offering_scope=["thesis"],
    )

    ineligible = reserve_installment_credit(
        proposal_customer,
        "attempt-95050302-ineligible",
        kind="deposit",
        offering="research_proposal",
        amount_due=425,
    )

    assert ineligible.allocations == ()
    assert ineligible.credit_applied == 0
    assert ineligible.stars_due == 425
    assert wallet_balance(proposal_customer) == WalletBalance(
        available=100, allocated=0
    )

    covered_customer = Customer.objects.create(
        telegram_id=95050303, display_name="مشتری 95050303"
    )
    grant_credit(
        covered_customer,
        500,
        source_reference="discount:THESIS500",
        offering_scope=["thesis"],
    )

    covered = reserve_installment_credit(
        covered_customer,
        "attempt-95050303-covered",
        kind="final_payment",
        offering="thesis",
        amount_due=425,
    )

    assert covered.credit_applied == 425
    assert covered.stars_due == 0
    assert [item.amount for item in covered.allocations] == [425]
    assert wallet_balance(covered_customer) == WalletBalance(
        available=75, allocated=425
    )


@pytest.mark.django_db
def test_reservation_rejects_top_up_and_revision_fee_without_allocating_credit():
    customer = Customer.objects.create(
        telegram_id=95050304, display_name="مشتری 95050304"
    )
    grant_credit(
        customer, 100, source_reference="discount:NOFEE", offering_scope=[]
    )

    for index, kind in enumerate(["top_up", "revision_fee"]):
        with pytest.raises(InvalidReservation):
            reserve_installment_credit(
                customer,
                f"attempt-95050304-{index}",
                kind=kind,
                offering="thesis",
                amount_due=50,
            )

    assert WalletAllocation.objects.count() == 0
    assert WalletReservation.objects.count() == 0
    assert wallet_balance(customer) == WalletBalance(available=100, allocated=0)
