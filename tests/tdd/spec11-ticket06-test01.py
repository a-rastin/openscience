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
from wallet.models import (  # noqa: E402
    WalletAllocation,
    WalletGrant,
    WalletLedgerEntry,
)
from wallet.services import (  # noqa: E402
    WalletBalance,
    release_installment_credit,
    reserve_installment_credit,
    wallet_balance,
)


@pytest.mark.django_db
def test_manager_debit_against_reserved_credit_and_compensating_credit_restore_original_grant():
    manager = get_user_model().objects.create_user(
        username="manager-110601",
        password="unused-password",
        is_staff=True,
        is_superuser=True,
    )
    customer = Customer.objects.create(
        telegram_id=110601, display_name="Reserved Wallet Customer 110601"
    )
    client = Client()
    client.force_login(manager)
    url = reverse("admin:access_customer_adjust_wallet", args=[customer.pk])

    credited = client.post(
        url,
        {
            "operation": "credit",
            "amount": "100",
            "reason": "بازگشت اعتبار",
            "expected_version": "0",
            "correlation_key": "reserved-credit-110601",
        },
        secure=True,
    )
    assert credited.status_code == 302
    grant = WalletGrant.objects.get(customer=customer)
    reserve_installment_credit(
        customer,
        "attempt-reserved-110601",
        kind="deposit",
        offering="thesis",
        amount_due=80,
    )
    assert wallet_balance(customer) == WalletBalance(available=20, allocated=80)

    rejected = client.post(
        url,
        {
            "operation": "debit",
            "amount": "21",
            "reason": "اصلاح موجودی",
            "expected_version": "1",
            "correlation_key": "reserved-debit-reject-110601",
        },
        secure=True,
    )
    assert rejected.status_code == 409
    customer.refresh_from_db()
    assert customer.wallet_version == 1
    assert wallet_balance(customer) == WalletBalance(available=20, allocated=80)
    assert WalletLedgerEntry.objects.filter(customer=customer).count() == 1
    assert ManagerAction.objects.filter(
        correlation_key="reserved-debit-reject-110601"
    ).count() == 0

    debited = client.post(
        url,
        {
            "operation": "debit",
            "amount": "20",
            "reason": "اصلاح موجودی",
            "expected_version": "1",
            "correlation_key": "reserved-debit-110601",
        },
        secure=True,
    )
    assert debited.status_code == 302
    customer.refresh_from_db()
    assert customer.wallet_version == 2
    assert wallet_balance(customer) == WalletBalance(available=0, allocated=80)
    allocation = WalletAllocation.objects.get(
        attempt_reference="attempt-reserved-110601"
    )
    assert allocation.status == "allocated"
    assert allocation.amount == 80
    assert list(
        WalletLedgerEntry.objects.filter(customer=customer)
        .order_by("id")
        .values_list("grant_id", "amount")
    ) == [(grant.pk, 100), (grant.pk, -20)]
    original_debit = WalletLedgerEntry.objects.filter(
        customer=customer, amount=-20
    ).get()
    original_debit_id = original_debit.pk

    released = release_installment_credit(customer, "attempt-reserved-110601")
    assert released.released == 80
    assert released.balance == WalletBalance(available=80, allocated=0)
    allocation.refresh_from_db()
    assert allocation.status == "released"

    corrected = client.post(
        url,
        {
            "operation": "credit",
            "amount": "20",
            "reason": "اصلاح برداشت اشتباه",
            "expected_version": "2",
            "correlation_key": "reserved-credit-fix-110601",
        },
        secure=True,
    )
    assert corrected.status_code == 302
    customer.refresh_from_db()
    assert customer.wallet_version == 3
    assert wallet_balance(customer) == WalletBalance(available=100, allocated=0)
    assert WalletGrant.objects.filter(customer=customer).count() == 1
    grant.refresh_from_db()
    assert grant.amount == 100
    assert grant.offering_scope == []
    entries = list(
        WalletLedgerEntry.objects.filter(customer=customer)
        .order_by("id")
        .values_list("grant_id", "amount")
    )
    assert entries == [(grant.pk, 100), (grant.pk, -20), (grant.pk, 20)]
    original_debit.refresh_from_db()
    assert original_debit.pk == original_debit_id
    assert original_debit.grant_id == grant.pk
    assert original_debit.amount == -20
