import os

import pytest

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "openscience.test_settings")

import django

django.setup()

from access.models import Customer  # noqa: E402
from wallet.models import (  # noqa: E402
    WalletAllocation,
    WalletGrant,
    WalletLedgerEntry,
)
from wallet.services import (  # noqa: E402
    InvalidReservation,
    ReservationConflict,
    WalletBalance,
    grant_credit,
    release_installment_credit,
    reserve_installment_credit,
    wallet_balance,
)


@pytest.mark.django_db
def test_replaying_release_is_idempotent_and_leaves_other_attempts_and_ledger_intact():
    customer = Customer.objects.create(
        telegram_id=9506103, display_name="مشتری 9506103"
    )
    thesis = grant_credit(
        customer,
        80,
        source_reference="discount:REPLAYTHESIS80",
        offering_scope=["thesis"],
    )
    unrestricted = grant_credit(
        customer,
        100,
        source_reference="discount:REPLAYSHOP100",
        offering_scope=[],
    )
    reserve_installment_credit(
        customer,
        "attempt-replay-a-9506103",
        kind="deposit",
        offering="thesis",
        amount_due=120,
    )
    reserve_installment_credit(
        customer,
        "attempt-replay-b-9506103",
        kind="final_payment",
        offering="paper",
        amount_due=60,
    )
    assert wallet_balance(customer) == WalletBalance(
        available=0, allocated=180
    )

    other = Customer.objects.create(
        telegram_id=9506104, display_name="مشتری 9506104"
    )
    with pytest.raises(ReservationConflict):
        release_installment_credit(other, "attempt-replay-a-9506103")
    with pytest.raises(InvalidReservation):
        release_installment_credit(customer, "attempt-unknown-9506103")

    first = release_installment_credit(customer, "attempt-replay-a-9506103")
    assert first.released == 120
    assert first.balance == WalletBalance(available=120, allocated=60)
    statuses_a = list(
        WalletAllocation.objects.filter(
            attempt_reference="attempt-replay-a-9506103"
        )
        .order_by("id")
        .values_list("grant_id", "amount", "status")
    )
    assert statuses_a == [
        (thesis.pk, 80, "released"),
        (unrestricted.pk, 40, "released"),
    ]
    statuses_b = list(
        WalletAllocation.objects.filter(
            attempt_reference="attempt-replay-b-9506103"
        )
        .order_by("id")
        .values_list("grant_id", "amount", "status")
    )
    assert statuses_b == [(unrestricted.pk, 60, "allocated")]

    replay = release_installment_credit(customer, "attempt-replay-a-9506103")
    assert replay.released == 0
    assert replay.balance == WalletBalance(available=120, allocated=60)
    assert list(
        WalletAllocation.objects.filter(
            attempt_reference="attempt-replay-a-9506103"
        )
        .order_by("id")
        .values_list("status", flat=True)
    ) == ["released", "released"]
    assert list(
        WalletAllocation.objects.filter(
            attempt_reference="attempt-replay-b-9506103"
        ).values_list("status", flat=True)
    ) == ["allocated"]

    expiry = release_installment_credit(customer, "attempt-replay-b-9506103")
    assert expiry.released == 60
    assert expiry.balance == WalletBalance(available=180, allocated=0)
    expiry_replay = release_installment_credit(
        customer, "attempt-replay-b-9506103"
    )
    assert expiry_replay.released == 0
    assert expiry_replay.balance == WalletBalance(available=180, allocated=0)

    assert WalletGrant.objects.filter(customer=customer).count() == 2
    assert list(
        WalletLedgerEntry.objects.filter(customer=customer)
        .order_by("id")
        .values_list("amount", flat=True)
    ) == [80, 100]


@pytest.mark.django_db
def test_releasing_an_unfunded_reservation_changes_nothing():
    customer = Customer.objects.create(
        telegram_id=9506105, display_name="مشتری 9506105"
    )
    reserve_installment_credit(
        customer,
        "attempt-unfunded-9506105",
        kind="deposit",
        offering="thesis",
        amount_due=425,
    )

    result = release_installment_credit(
        customer, "attempt-unfunded-9506105"
    )

    assert result.released == 0
    assert result.balance == WalletBalance(available=0, allocated=0)
    assert WalletAllocation.objects.count() == 0
    assert WalletGrant.objects.count() == 0
    assert WalletLedgerEntry.objects.count() == 0
