import os

import pytest

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "openscience.test_settings")

import django

django.setup()

from django.contrib.auth import get_user_model  # noqa: E402
from django.test import Client  # noqa: E402
from django.urls import reverse  # noqa: E402

from access.models import Customer  # noqa: E402
from audit.models import ManagerAction  # noqa: E402
from wallet.models import WalletLedgerEntry  # noqa: E402
from wallet.services import (  # noqa: E402
    AdjustmentStale,
    WalletBalance,
    adjust_wallet,
    wallet_balance,
)


@pytest.mark.django_db
def test_stale_wallet_adjustment_is_rejected_with_latest_version_and_no_write():
    manager = get_user_model().objects.create_user(
        username="manager-950607",
        password="unused-password",
        is_staff=True,
        is_superuser=True,
    )
    customer = Customer.objects.create(
        telegram_id=950607, display_name="مشتری 950607"
    )
    adjust_wallet(
        customer,
        100,
        reason="بازگشت اعتبار",
        actor=manager,
        correlation_key="initial-950607",
        expected_version=0,
    )

    with pytest.raises(AdjustmentStale) as stale:
        adjust_wallet(
            customer,
            50,
            reason="اصلاح موجودی",
            actor=manager,
            correlation_key="stale-direct-950607",
            expected_version=0,
        )
    assert stale.value.customer.wallet_version == 1

    client = Client()
    client.force_login(manager)
    url = reverse("admin:access_customer_adjust_wallet", args=[customer.pk])
    response = client.post(
        url,
        {
            "operation": "credit",
            "amount": "50",
            "reason": "اصلاح موجودی",
            "expected_version": "0",
            "correlation_key": "stale-admin-950607",
        },
    )
    assert response.status_code == 409
    html = response.content.decode()
    assert "1" in html
    assert "Version" in html or "version" in html
    customer.refresh_from_db()
    assert wallet_balance(customer) == WalletBalance(available=100, allocated=0)
    assert WalletLedgerEntry.objects.filter(customer=customer).count() == 1
    assert ManagerAction.objects.count() == 1
