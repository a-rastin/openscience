import os

import pytest

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "openscience.test_settings")

import django

django.setup()

from django.contrib.auth import get_user_model  # noqa: E402

from access.models import Customer  # noqa: E402
from audit.models import ManagerAction  # noqa: E402
from wallet.models import (  # noqa: E402
    WalletAllocation,
    WalletGrant,
    WalletLedgerEntry,
)
from wallet.services import (  # noqa: E402
    InsufficientCredit,
    WalletBalance,
    adjust_wallet,
    grant_credit,
    wallet_balance,
)


@pytest.mark.django_db
def test_deduction_uses_only_unallocated_credit_and_preserves_allocations():
    manager = get_user_model().objects.create_user(
        username="manager-950608",
        password="unused-password",
        is_staff=True,
        is_superuser=True,
    )
    customer = Customer.objects.create(
        telegram_id=950608, display_name="مشتری 950608"
    )
    grant_credit(
        customer, 100, source_reference="discount:SEED950608", offering_scope=[]
    )
    grant = WalletGrant.objects.get(customer=customer)
    allocation = WalletAllocation.objects.create(
        grant=grant,
        attempt_reference="attempt-950608",
        amount=40,
        status="allocated",
    )

    with pytest.raises(InsufficientCredit):
        adjust_wallet(
            customer,
            -61,
            reason="اصلاح موجودی",
            actor=manager,
            correlation_key="excess-950608",
            expected_version=0,
        )
    customer.refresh_from_db()
    assert wallet_balance(customer) == WalletBalance(available=60, allocated=40)
    assert WalletLedgerEntry.objects.filter(customer=customer).count() == 1
    assert ManagerAction.objects.count() == 0
    assert customer.wallet_version == 0

    assert adjust_wallet(
        customer,
        -60,
        reason="اصلاح موجودی",
        actor=manager,
        correlation_key="unallocated-950608",
        expected_version=0,
    ) == WalletBalance(available=0, allocated=40)

    allocation.refresh_from_db()
    assert allocation.status == "allocated"
    assert allocation.amount == 40
    customer.refresh_from_db()
    assert wallet_balance(customer) == WalletBalance(available=0, allocated=40)
    assert list(
        WalletLedgerEntry.objects.filter(customer=customer)
        .order_by("id")
        .values_list("grant_id", "amount")
    ) == [(grant.pk, 100), (grant.pk, -60)]
    assert ManagerAction.objects.count() == 1

    with pytest.raises(InsufficientCredit):
        adjust_wallet(
            customer,
            -1,
            reason="اصلاح موجودی",
            actor=manager,
            correlation_key="empty-950608",
            expected_version=1,
        )
    assert ManagerAction.objects.count() == 1
