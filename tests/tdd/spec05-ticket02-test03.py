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
from wallet.services import WalletBalance, grant_credit, wallet_balance  # noqa: E402


@pytest.mark.django_db
def test_rejected_adjustments_leave_balance_and_history_unchanged():
    User = get_user_model()
    manager = User.objects.create_user(
        username="manager-950603",
        password="unused-password",
        is_staff=True,
        is_superuser=True,
    )
    nonstaff = User.objects.create_user(
        username="customer-950603",
        password="unused-password",
        is_staff=False,
    )
    staff_without_permission = User.objects.create_user(
        username="staff-950603",
        password="unused-password",
        is_staff=True,
    )
    customer = Customer.objects.create(
        telegram_id=950603, display_name="مشتری 950603"
    )
    grant_credit(
        customer, 100, source_reference="discount:SEED950603", offering_scope=[]
    )
    url = reverse("admin:access_customer_adjust_wallet", args=[customer.pk])
    valid = {
        "operation": "credit",
        "amount": "50",
        "reason": "بازگشت اعتبار",
        "expected_version": "0",
        "correlation_key": "valid-key-950603",
    }
    client = Client()

    for user in (None, nonstaff, staff_without_permission):
        if user is None:
            client.logout()
        else:
            client.force_login(user)
        response = client.post(url, valid)
        assert response.status_code in (302, 403)
        assert wallet_balance(customer) == WalletBalance(available=100, allocated=0)
        assert WalletLedgerEntry.objects.filter(customer=customer).count() == 1
        assert ManagerAction.objects.count() == 0

    client.force_login(manager)
    invalid_payloads = [
        {**valid, "reason": "   "},
        {**valid, "reason": ""},
        {**valid, "amount": "0"},
        {**valid, "amount": "1.5"},
        {**valid, "amount": "0.25"},
        {**valid, "operation": "debit", "amount": "0"},
        {**valid, "operation": "debit", "amount": "1.5"},
        {key: value for key, value in valid.items() if key != "expected_version"},
    ]
    for payload in invalid_payloads:
        response = client.post(url, payload)
        assert response.status_code == 400
        customer.refresh_from_db()
        assert wallet_balance(customer) == WalletBalance(
            available=100, allocated=0
        )
        assert list(
            WalletLedgerEntry.objects.filter(customer=customer).values_list(
                "amount", flat=True
            )
        ) == [100]
        assert ManagerAction.objects.count() == 0
