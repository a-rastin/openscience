import os

import pytest

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "openscience.test_settings")

import django

django.setup()

from access.models import Customer  # noqa: E402
from wallet.models import WalletGrant, WalletLedgerEntry  # noqa: E402
from wallet.services import (  # noqa: E402
    InvalidGrant,
    WalletBalance,
    grant_credit,
    wallet_balance,
)


@pytest.mark.django_db
@pytest.mark.parametrize(
    "amount", [0, -50, 1.5, 0.25, True, "100", None]
)
def test_invalid_grant_amounts_write_no_partial_records(amount):
    customer = Customer.objects.create(
        telegram_id=950301, display_name="مشتری 950301"
    )

    with pytest.raises(InvalidGrant):
        grant_credit(
            customer,
            amount,
            source_reference="discount:INVALID",
            offering_scope=["thesis"],
        )

    assert WalletGrant.objects.count() == 0
    assert WalletLedgerEntry.objects.count() == 0
    assert wallet_balance(customer) == WalletBalance(available=0, allocated=0)


@pytest.mark.django_db
def test_new_credit_preserves_previous_ledger_entries_and_history_is_immutable():
    customer = Customer.objects.create(
        telegram_id=950302, display_name="مشتری 950302"
    )
    grant_credit(
        customer, 100, source_reference="discount:FIRST", offering_scope=[]
    )
    grant_credit(
        customer, 40, source_reference="discount:SECOND", offering_scope=[]
    )

    entries = list(
        WalletLedgerEntry.objects.filter(customer=customer)
        .order_by("created_at", "id")
        .values_list("grant__source_reference", "amount")
    )
    assert entries == [
        ("discount:FIRST", 100),
        ("discount:SECOND", 40),
    ]
    assert wallet_balance(customer) == WalletBalance(available=140, allocated=0)

    first = WalletLedgerEntry.objects.filter(customer=customer).order_by(
        "created_at", "id"
    ).first()
    first.amount = 5
    with pytest.raises(ValueError):
        first.save()
    with pytest.raises(ValueError):
        first.delete()
    with pytest.raises(ValueError):
        WalletLedgerEntry.objects.filter(customer=customer).update(amount=5)
    with pytest.raises(ValueError):
        WalletLedgerEntry.objects.filter(customer=customer).delete()

    assert list(
        WalletLedgerEntry.objects.filter(customer=customer)
        .order_by("created_at", "id")
        .values_list("amount", flat=True)
    ) == [100, 40]
