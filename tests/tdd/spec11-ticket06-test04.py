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
from catalog.models import Offering  # noqa: E402
from wallet.models import WalletGrant, WalletLedgerEntry  # noqa: E402
from wallet.services import (  # noqa: E402
    WalletBalance,
    release_installment_credit,
    reserve_installment_credit,
    wallet_balance,
)


@pytest.mark.django_db
def test_adjustment_retry_conflict_stale_latest_balance_and_no_overspend():
    manager = get_user_model().objects.create_user(
        username="manager-110604",
        password="unused-password",
        is_staff=True,
        is_superuser=True,
    )
    customer = Customer.objects.create(
        telegram_id=110604, display_name="Retry Customer 110604"
    )
    client = Client()
    client.force_login(manager)
    url = reverse("admin:access_customer_adjust_wallet", args=[customer.pk])
    credit_payload = {
        "operation": "credit",
        "amount": "100",
        "reason": "بازگشت اعتبار",
        "expected_version": "0",
        "correlation_key": "retry-credit-110604",
    }

    first = client.post(url, credit_payload, secure=True)
    assert first.status_code == 302
    repeated = client.post(url, credit_payload, secure=True)
    assert repeated.status_code == 302
    customer.refresh_from_db()
    assert customer.wallet_version == 1
    assert wallet_balance(customer) == WalletBalance(available=100, allocated=0)
    assert WalletGrant.objects.filter(customer=customer).count() == 1
    assert WalletLedgerEntry.objects.filter(customer=customer).count() == 1
    assert ManagerAction.objects.filter(
        correlation_key="retry-credit-110604"
    ).count() == 1

    for changed in (
        {"amount": "50"},
        {"reason": "دلیل دیگر"},
        {"expected_version": "1"},
    ):
        conflict = client.post(
            url, {**credit_payload, **changed}, secure=True
        )
        assert conflict.status_code == 409
    customer.refresh_from_db()
    assert customer.wallet_version == 1
    assert wallet_balance(customer) == WalletBalance(available=100, allocated=0)
    assert WalletGrant.objects.filter(customer=customer).count() == 1
    assert WalletLedgerEntry.objects.filter(customer=customer).count() == 1
    assert ManagerAction.objects.count() == 1

    Offering.objects.get_or_create(key="thesis", defaults={"title": "thesis"})
    reserve_installment_credit(
        customer,
        "attempt-retry-110604",
        kind="deposit",
        offering="thesis",
        amount_due=40,
    )
    assert wallet_balance(customer) == WalletBalance(available=60, allocated=40)

    stale = client.post(
        url,
        {
            "operation": "credit",
            "amount": "20",
            "reason": "ویرایش منقضی",
            "expected_version": "0",
            "correlation_key": "stale-credit-110604",
        },
        secure=True,
    )
    assert stale.status_code == 409
    stale_html = stale.content.decode()
    assert "Available: 60 Stars; Allocated: 40 Stars" in stale_html
    assert "Latest version is 1." in stale_html
    customer.refresh_from_db()
    assert customer.wallet_version == 1
    assert wallet_balance(customer) == WalletBalance(available=60, allocated=40)
    assert not ManagerAction.objects.filter(
        correlation_key="stale-credit-110604"
    ).exists()

    release_installment_credit(customer, "attempt-retry-110604")
    assert wallet_balance(customer) == WalletBalance(available=100, allocated=0)

    first_debit = client.post(
        url,
        {
            "operation": "debit",
            "amount": "60",
            "reason": "اصلاح موجودی الف",
            "expected_version": "1",
            "correlation_key": "debit-first-110604",
        },
        secure=True,
    )
    assert first_debit.status_code == 302
    stale_debit = client.post(
        url,
        {
            "operation": "debit",
            "amount": "60",
            "reason": "اصلاح موجودی ب",
            "expected_version": "1",
            "correlation_key": "debit-second-110604",
        },
        secure=True,
    )
    assert stale_debit.status_code == 409
    customer.refresh_from_db()
    assert customer.wallet_version == 2
    assert wallet_balance(customer) == WalletBalance(available=40, allocated=0)
    assert list(
        WalletLedgerEntry.objects.filter(customer=customer)
        .order_by("id")
        .values_list("amount", flat=True)
    ) == [100, -60]
    assert ManagerAction.objects.count() == 2
