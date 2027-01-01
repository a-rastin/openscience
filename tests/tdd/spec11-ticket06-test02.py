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
from wallet.models import WalletGrant, WalletLedgerEntry  # noqa: E402
from wallet.services import WalletBalance, wallet_balance  # noqa: E402


@pytest.mark.django_db
def test_adjustment_validation_and_compensating_credit_retain_original_grant_references():
    manager = get_user_model().objects.create_user(
        username="manager-110602",
        password="unused-password",
        is_staff=True,
        is_superuser=True,
    )
    customer = Customer.objects.create(
        telegram_id=110602, display_name="Validation Customer 110602"
    )
    client = Client()
    client.force_login(manager)
    url = reverse("admin:access_customer_adjust_wallet", args=[customer.pk])

    invalid_credit_debit = [
        {"reason": ""},
        {"reason": "   "},
        {"amount": "0"},
        {"amount": "-5"},
        {"amount": "1.5"},
        {"amount": "2.5"},
        {"amount": "abc"},
    ]
    for operation in ("credit", "debit"):
        for index, override in enumerate(invalid_credit_debit):
            payload = {
                "operation": operation,
                "amount": "10",
                "reason": "اصلاح موجودی",
                "expected_version": "0",
                "correlation_key": f"invalid-{operation}-{index}-110602",
                **override,
            }
            response = client.post(url, payload, secure=True)
            assert response.status_code == 400
            assert ManagerAction.objects.count() == 0
            assert WalletGrant.objects.count() == 0
            assert WalletLedgerEntry.objects.count() == 0
            assert wallet_balance(customer) == WalletBalance(available=0, allocated=0)

    for operation in ("credit", "debit"):
        invalid_operation = client.post(
            url,
            {
                "operation": f"invalid-{operation}",
                "amount": "10",
                "reason": "اصلاح موجودی",
                "expected_version": "0",
                "correlation_key": f"invalid-op-{operation}-110602",
            },
            secure=True,
        )
        assert invalid_operation.status_code == 400
    assert ManagerAction.objects.count() == 0

    credited = client.post(
        url,
        {
            "operation": "credit",
            "amount": "100",
            "reason": "بازگشت اعتبار",
            "expected_version": "0",
            "correlation_key": "validate-credit-110602",
        },
        secure=True,
    )
    assert credited.status_code == 302
    grant = WalletGrant.objects.get(customer=customer)

    for index, override in enumerate(
        [{"reason": " "}, {"amount": "0"}, {"amount": "1.5"}, {"amount": "-3"}]
    ):
        response = client.post(
            url,
            {
                "operation": "debit",
                "amount": "40",
                "reason": "اصلاح موجودی",
                "expected_version": "1",
                "correlation_key": f"invalid-debit-{index}-110602",
                **override,
            },
            secure=True,
        )
        assert response.status_code == 400
    customer.refresh_from_db()
    assert customer.wallet_version == 1
    assert wallet_balance(customer) == WalletBalance(available=100, allocated=0)
    assert ManagerAction.objects.count() == 1

    debited = client.post(
        url,
        {
            "operation": "debit",
            "amount": "40",
            "reason": "اصلاح موجودی",
            "expected_version": "1",
            "correlation_key": "validate-debit-110602",
        },
        secure=True,
    )
    assert debited.status_code == 302
    original_debit = WalletLedgerEntry.objects.filter(
        customer=customer, amount=-40
    ).get()
    original_debit_id = original_debit.pk

    corrected = client.post(
        url,
        {
            "operation": "credit",
            "amount": "40",
            "reason": "اصلاح برداشت اشتباه",
            "expected_version": "2",
            "correlation_key": "validate-correct-110602",
        },
        secure=True,
    )
    assert corrected.status_code == 302
    customer.refresh_from_db()
    assert customer.wallet_version == 3
    assert wallet_balance(customer) == WalletBalance(available=100, allocated=0)
    assert WalletGrant.objects.filter(customer=customer).count() == 1
    assert list(
        WalletLedgerEntry.objects.filter(customer=customer)
        .order_by("id")
        .values_list("grant_id", "amount")
    ) == [(grant.pk, 100), (grant.pk, -40), (grant.pk, 40)]
    original_debit.refresh_from_db()
    assert original_debit.pk == original_debit_id
    assert original_debit.grant_id == grant.pk
    assert original_debit.amount == -40
    assert WalletLedgerEntry.objects.filter(
        customer=customer, amount=40
    ).get().grant_id == grant.pk
