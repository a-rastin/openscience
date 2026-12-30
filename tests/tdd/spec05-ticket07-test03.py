import os

import pytest

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "openscience.test_settings")

import django

django.setup()

from access.models import Customer  # noqa: E402
from wallet.models import WalletAllocation, WalletLedgerEntry  # noqa: E402
from wallet.services import (  # noqa: E402
    AllocationConflict,
    WalletBalance,
    grant_credit,
    release_installment_credit,
    reserve_installment_credit,
    reverse_installment_credit,
    spend_installment_credit,
    wallet_balance,
)


@pytest.mark.django_db
def test_replaying_settlement_with_a_new_retry_key_posts_one_spend_per_allocation():
    customer = Customer.objects.create(
        telegram_id=95070301, display_name="مشتری 95070301"
    )
    thesis = grant_credit(
        customer,
        80,
        source_reference="discount:REPLAYSETTLETHESIS",
        offering_scope=["thesis"],
    )
    unrestricted = grant_credit(
        customer,
        100,
        source_reference="discount:REPLAYSETTLESHOP",
        offering_scope=[],
    )
    attempt = "attempt-settle-replay-95070301"
    reserve_installment_credit(
        customer,
        attempt,
        kind="deposit",
        offering="thesis",
        amount_due=120,
    )

    first = spend_installment_credit(
        customer, attempt, retry_key="settle-first-95070301"
    )
    assert first.spent == 120
    assert first.balance == WalletBalance(available=60, allocated=0)

    replay = spend_installment_credit(
        customer, attempt, retry_key="settle-retry-95070301"
    )
    assert replay.spent == 0
    assert replay.balance == WalletBalance(available=60, allocated=0)

    spends = list(
        WalletLedgerEntry.objects.filter(customer=customer, amount__lt=0)
        .order_by("id")
        .values_list("grant_id", "amount")
    )
    assert spends == [(thesis.pk, -80), (unrestricted.pk, -40)]
    assert list(
        WalletAllocation.objects.filter(attempt_reference=attempt)
        .order_by("id")
        .values_list("status", flat=True)
    ) == ["spent", "spent"]
    assert list(
        WalletLedgerEntry.objects.filter(customer=customer)
        .order_by("id")
        .values_list("amount", flat=True)
    ) == [80, 100, -80, -40]


@pytest.mark.django_db
def test_released_credit_cannot_be_spent_and_unspent_credit_cannot_be_reversed():
    released_customer = Customer.objects.create(
        telegram_id=95070302, display_name="مشتری 95070302"
    )
    grant_credit(
        released_customer,
        100,
        source_reference="discount:RELEASED100",
        offering_scope=[],
    )
    released_attempt = "attempt-released-spend-95070302"
    reserve_installment_credit(
        released_customer,
        released_attempt,
        kind="deposit",
        offering="thesis",
        amount_due=50,
    )
    release_installment_credit(released_customer, released_attempt)

    with pytest.raises(AllocationConflict):
        spend_installment_credit(
            released_customer,
            released_attempt,
            retry_key="spend-released-95070302",
        )

    assert list(
        WalletAllocation.objects.filter(attempt_reference=released_attempt)
        .values_list("status", flat=True)
    ) == ["released"]
    assert list(
        WalletLedgerEntry.objects.filter(customer=released_customer)
        .order_by("id")
        .values_list("amount", flat=True)
    ) == [100]
    assert wallet_balance(released_customer) == WalletBalance(
        available=100, allocated=0
    )

    unspent_customer = Customer.objects.create(
        telegram_id=95070303, display_name="مشتری 95070303"
    )
    grant_credit(
        unspent_customer,
        100,
        source_reference="discount:UNSPENT100",
        offering_scope=[],
    )
    unspent_attempt = "attempt-unspent-reverse-95070303"
    reserve_installment_credit(
        unspent_customer,
        unspent_attempt,
        kind="final_payment",
        offering="thesis",
        amount_due=50,
    )

    with pytest.raises(AllocationConflict):
        reverse_installment_credit(
            unspent_customer,
            unspent_attempt,
            retry_key="reverse-unspent-95070303",
        )

    assert list(
        WalletAllocation.objects.filter(attempt_reference=unspent_attempt)
        .values_list("status", flat=True)
    ) == ["allocated"]
    assert list(
        WalletLedgerEntry.objects.filter(customer=unspent_customer)
        .order_by("id")
        .values_list("amount", flat=True)
    ) == [100]
    assert wallet_balance(unspent_customer) == WalletBalance(
        available=50, allocated=50
    )
