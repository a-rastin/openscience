import os

import pytest

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "openscience.test_settings")

import django

django.setup()

from django.utils import timezone  # noqa: E402

from access.models import Customer  # noqa: E402
from catalog.models import Offering  # noqa: E402
from wallet.models import WalletGrant, WalletLedgerEntry  # noqa: E402
from wallet.services import WalletBalance, grant_credit, wallet_balance  # noqa: E402


@pytest.mark.django_db
def test_grant_credit_persists_owner_source_scope_time_signed_ledger_and_replay_adds_nothing():
    customer = Customer.objects.create(
        telegram_id=950201, display_name="مشتری 950201"
    )
    assert Offering.objects.filter(key="thesis").exists()
    before = timezone.now()

    grant = grant_credit(
        customer,
        100,
        source_reference="discount:WELCOME100",
        offering_scope=["thesis"],
    )

    assert grant.customer_id == customer.pk
    assert grant.source_reference == "discount:WELCOME100"
    assert grant.amount == 100
    assert grant.offering_scope == ["thesis"]
    assert grant.created_at >= before
    assert list(
        WalletLedgerEntry.objects.filter(customer=customer).values_list(
            "grant_id", "amount"
        )
    ) == [(grant.pk, 100)]

    replayed = grant_credit(
        customer,
        100,
        source_reference="discount:WELCOME100",
        offering_scope=["thesis"],
    )

    assert replayed.pk == grant.pk
    assert WalletGrant.objects.count() == 1
    assert WalletLedgerEntry.objects.count() == 1
    assert wallet_balance(customer) == WalletBalance(available=100, allocated=0)
