import os

import pytest

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "openscience.test_settings")

import django

django.setup()

from django.contrib.auth import get_user_model  # noqa: E402

from access.models import Customer  # noqa: E402
from audit.models import ManagerAction  # noqa: E402
from wallet.models import WalletGrant, WalletLedgerEntry  # noqa: E402
from wallet.services import (  # noqa: E402
    AdjustmentConflict,
    WalletBalance,
    adjust_wallet,
    wallet_balance,
)


@pytest.mark.django_db
def test_retry_same_adjustment_key_applies_once_and_rejects_changed_input():
    User = get_user_model()
    manager = User.objects.create_user(
        username="manager-950604",
        password="unused-password",
        is_staff=True,
        is_superuser=True,
    )
    other_manager = User.objects.create_user(
        username="manager-950604-other",
        password="unused-password",
        is_staff=True,
        is_superuser=True,
    )
    customer = Customer.objects.create(
        telegram_id=950604, display_name="مشتری 950604"
    )
    key = "retry-key-950604"
    fields = {
        "reason": "بازگشت اعتبار",
        "actor": manager,
        "correlation_key": key,
        "expected_version": 0,
    }

    assert adjust_wallet(customer, 100, **fields) == WalletBalance(
        available=100, allocated=0
    )
    assert adjust_wallet(customer, 100, **fields) == WalletBalance(
        available=100, allocated=0
    )
    assert WalletGrant.objects.filter(customer=customer).count() == 1
    assert WalletLedgerEntry.objects.filter(customer=customer).count() == 1
    assert ManagerAction.objects.count() == 1
    assert wallet_balance(customer) == WalletBalance(available=100, allocated=0)

    for changed in (
        {**fields, "amount": 50},
        {**fields, "reason": "دلیل دیگر"},
        {**fields, "actor": other_manager},
        {**fields, "expected_version": 1},
    ):
        amount = changed.pop("amount", 100)
        with pytest.raises(AdjustmentConflict):
            adjust_wallet(customer, amount, **changed)

    customer.refresh_from_db()
    assert wallet_balance(customer) == WalletBalance(available=100, allocated=0)
    assert WalletGrant.objects.filter(customer=customer).count() == 1
    assert WalletLedgerEntry.objects.filter(customer=customer).count() == 1
    assert ManagerAction.objects.count() == 1
