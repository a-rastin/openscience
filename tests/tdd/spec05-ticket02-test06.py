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
    WalletBalance,
    adjust_wallet,
    grant_credit,
    wallet_balance,
)


@pytest.mark.django_db
def test_audit_write_failure_rolls_back_credit_and_debit_adjustments(monkeypatch):
    manager = get_user_model().objects.create_user(
        username="manager-950606",
        password="unused-password",
        is_staff=True,
        is_superuser=True,
    )
    customer = Customer.objects.create(
        telegram_id=950606, display_name="مشتری 950606"
    )

    def fail_save(self, *args, **kwargs):
        raise RuntimeError("history write failed")

    monkeypatch.setattr(ManagerAction, "save", fail_save)

    with pytest.raises(RuntimeError, match="history write failed"):
        adjust_wallet(
            customer,
            100,
            reason="بازگشت اعتبار",
            actor=manager,
            correlation_key="failed-credit-950606",
            expected_version=0,
        )
    customer.refresh_from_db()
    assert customer.wallet_version == 0
    assert wallet_balance(customer) == WalletBalance(available=0, allocated=0)
    assert WalletGrant.objects.count() == 0
    assert WalletLedgerEntry.objects.count() == 0
    assert ManagerAction.objects.count() == 0

    monkeypatch.undo()
    grant_credit(
        customer, 100, source_reference="discount:SEED950606", offering_scope=[]
    )
    monkeypatch.setattr(ManagerAction, "save", fail_save)
    with pytest.raises(RuntimeError, match="history write failed"):
        adjust_wallet(
            customer,
            -40,
            reason="اصلاح موجودی",
            actor=manager,
            correlation_key="failed-debit-950606",
            expected_version=0,
        )
    customer.refresh_from_db()
    assert customer.wallet_version == 0
    assert wallet_balance(customer) == WalletBalance(available=100, allocated=0)
    assert list(
        WalletLedgerEntry.objects.filter(customer=customer).values_list(
            "amount", flat=True
        )
    ) == [100]
    assert ManagerAction.objects.count() == 0
