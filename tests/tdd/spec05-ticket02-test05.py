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
from wallet.services import adjust_wallet  # noqa: E402


@pytest.mark.django_db
def test_wallet_ledger_grant_and_manager_audit_history_are_not_editable_in_dashboard():
    manager = get_user_model().objects.create_user(
        username="manager-950605",
        password="unused-password",
        is_staff=True,
        is_superuser=True,
    )
    customer = Customer.objects.create(
        telegram_id=950605, display_name="مشتری 950605"
    )
    adjust_wallet(
        customer,
        100,
        reason="بازگشت اعتبار",
        actor=manager,
        correlation_key="history-key-950605",
        expected_version=0,
    )
    grant = WalletGrant.objects.get(customer=customer)
    entry = WalletLedgerEntry.objects.get(customer=customer)
    action = ManagerAction.objects.get()
    client = Client()
    client.force_login(manager)

    protected = [
        (
            reverse("admin:wallet_walletledgerentry_change", args=[entry.pk]),
            {"amount": "999"},
            "amount",
        ),
        (
            reverse("admin:wallet_walletgrant_change", args=[grant.pk]),
            {"amount": "999", "source_reference": "tampered"},
            "amount",
        ),
        (
            reverse("admin:audit_manageraction_change", args=[action.pk]),
            {"operation": "tampered"},
            "operation",
        ),
    ]
    for url, payload, _field in protected:
        response = client.post(url, payload)
        assert response.status_code == 403

    for url in (
        reverse("admin:wallet_walletledgerentry_add"),
        reverse("admin:wallet_walletgrant_add"),
        reverse("admin:audit_manageraction_add"),
    ):
        assert client.get(url).status_code == 403

    for model, obj in (
        ("wallet_walletledgerentry", entry),
        ("wallet_walletgrant", grant),
        ("audit_manageraction", action),
    ):
        delete_url = reverse(
            f"admin:{model}_delete", args=[obj.pk]
        )
        assert client.post(delete_url, {"post": "yes"}).status_code == 403

    entry.refresh_from_db()
    grant.refresh_from_db()
    action.refresh_from_db()
    assert entry.amount == 100
    assert grant.amount == 100
    assert grant.source_reference == "manager-adjustment:history-key-950605"
    assert action.operation == "adjust_wallet"
    assert WalletLedgerEntry.objects.count() == 1
    assert WalletGrant.objects.count() == 1
    assert ManagerAction.objects.count() == 1
