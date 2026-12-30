import os

import pytest

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "openscience.test_settings")

import django

django.setup()

from access.models import Customer  # noqa: E402
from orders.models import Order  # noqa: E402
from payments.models import PaymentObligation  # noqa: E402
from quotes.models import Quote  # noqa: E402
from wallet.services import (  # noqa: E402
    WalletBalance,
    grant_credit,
    release_installment_credit,
    reserve_installment_credit,
    reverse_installment_credit,
    spend_installment_credit,
    wallet_balance,
)


@pytest.mark.django_db
def test_restored_credit_keeps_scope_and_leaves_quote_and_installments_fixed():
    customer = Customer.objects.create(
        telegram_id=95070501, display_name="مشتری 95070501"
    )
    order = Order.objects.create(
        customer=customer,
        reference="order-95070501",
        title="عنوان",
        offering="thesis",
    )
    quote = Quote.objects.create(
        order=order, option="standard", total=240, duration=7
    )
    deposit = PaymentObligation.objects.create(
        quote=quote, kind="deposit", amount=120
    )
    final_payment = PaymentObligation.objects.create(
        quote=quote, kind="final_payment", amount=120
    )
    thesis = grant_credit(
        customer,
        80,
        source_reference="discount:SCOPETHESIS80",
        offering_scope=["thesis"],
    )
    unrestricted = grant_credit(
        customer,
        100,
        source_reference="discount:SCOPESHOP100",
        offering_scope=[],
    )

    original_attempt = "attempt-scope-original-95070501"
    reserve_installment_credit(
        customer,
        original_attempt,
        kind=deposit.kind,
        offering=order.offering,
        amount_due=deposit.amount,
    )
    spend_installment_credit(
        customer, original_attempt, retry_key="scope-spend-95070501"
    )
    reversal = reverse_installment_credit(
        customer, original_attempt, retry_key="scope-reverse-95070501"
    )
    assert reversal.balance == WalletBalance(available=180, allocated=0)
    assert wallet_balance(customer) == WalletBalance(
        available=180, allocated=0
    )

    proposal_attempt = "attempt-scope-proposal-95070501"
    proposal = reserve_installment_credit(
        customer,
        proposal_attempt,
        kind="deposit",
        offering="research_proposal",
        amount_due=425,
    )
    assert proposal.credit_applied == 100
    assert proposal.stars_due == 325
    assert [(item.grant_id, item.amount) for item in proposal.allocations] == [
        (unrestricted.pk, 100)
    ]
    assert wallet_balance(customer) == WalletBalance(
        available=80, allocated=100
    )
    release_installment_credit(customer, proposal_attempt)
    assert wallet_balance(customer) == WalletBalance(
        available=180, allocated=0
    )

    thesis_attempt = "attempt-scope-thesis-95070501"
    thesis_reservation = reserve_installment_credit(
        customer,
        thesis_attempt,
        kind="final_payment",
        offering="thesis",
        amount_due=120,
    )
    assert thesis_reservation.credit_applied == 120
    assert thesis_reservation.stars_due == 0
    assert [
        (item.grant_id, item.amount)
        for item in thesis_reservation.allocations
    ] == [(thesis.pk, 80), (unrestricted.pk, 40)]

    quote.refresh_from_db()
    deposit.refresh_from_db()
    final_payment.refresh_from_db()
    assert (quote.total, quote.option, quote.duration) == (
        240,
        "standard",
        7,
    )
    assert (deposit.amount, deposit.kind) == (120, "deposit")
    assert (final_payment.amount, final_payment.kind) == (
        120,
        "final_payment",
    )
