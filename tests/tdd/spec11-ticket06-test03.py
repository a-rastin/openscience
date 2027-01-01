import json
import os

import pytest

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "openscience.test_settings")

import django

django.setup()

from django.contrib.auth import get_user_model  # noqa: E402
from django.db import DatabaseError  # noqa: E402
from django.test import Client  # noqa: E402
from django.urls import reverse  # noqa: E402

from access.models import Customer  # noqa: E402
from audit.models import ManagerAction  # noqa: E402
from wallet.models import WalletGrant, WalletLedgerEntry  # noqa: E402
from wallet.services import WalletBalance, wallet_balance  # noqa: E402


@pytest.mark.django_db
def test_adjustment_audit_traces_redacted_change_and_audit_failure_rolls_back(monkeypatch):
    manager = get_user_model().objects.create_user(
        username="manager-110603",
        password="unused-password",
        is_staff=True,
        is_superuser=True,
    )
    customer = Customer.objects.create(
        telegram_id=110603, display_name="Trace Customer 110603"
    )
    client = Client()
    client.force_login(manager)
    url = reverse("admin:access_customer_adjust_wallet", args=[customer.pk])
    sensitive_email = "trace110603@example.com"
    sensitive_token = "trace-token-110603"
    sensitive_reason = (
        f"Credit for {sensitive_email} token={sensitive_token}"
    )

    def fail_save(self, *args, **kwargs):
        raise DatabaseError("injected wallet audit failure 110603")

    monkeypatch.setattr(ManagerAction, "save", fail_save)
    failed_credit = client.post(
        url,
        {
            "operation": "credit",
            "amount": "100",
            "reason": sensitive_reason,
            "expected_version": "0",
            "correlation_key": "trace-wallet-credit-110603",
        },
        secure=True,
    )
    assert failed_credit.status_code == 503
    assert "injected wallet audit failure" not in failed_credit.content.decode()
    customer.refresh_from_db()
    assert customer.wallet_version == 0
    assert wallet_balance(customer) == WalletBalance(available=0, allocated=0)
    assert WalletGrant.objects.count() == 0
    assert WalletLedgerEntry.objects.count() == 0
    assert ManagerAction.objects.count() == 0
    monkeypatch.undo()

    credit_payload = {
        "operation": "credit",
        "amount": "100",
        "reason": sensitive_reason,
        "expected_version": "0",
        "correlation_key": "trace-wallet-credit-110603",
    }
    credited = client.post(url, credit_payload, secure=True)
    assert credited.status_code == 302
    customer.refresh_from_db()
    assert customer.wallet_version == 1
    assert wallet_balance(customer) == WalletBalance(available=100, allocated=0)
    assert WalletGrant.objects.count() == 1
    assert WalletLedgerEntry.objects.count() == 1
    credit_action = ManagerAction.objects.get(
        correlation_key="trace-wallet-credit-110603"
    )
    assert credit_action.manager_id == manager.pk
    assert credit_action.target_type == "customer"
    assert credit_action.target_id == str(customer.pk)
    assert credit_action.operation == "adjust_wallet"
    assert credit_action.reason.startswith("Credit for")
    assert sensitive_email not in credit_action.reason
    assert sensitive_token not in credit_action.reason
    assert credit_action.created_at is not None
    assert credit_action.before == {
        "available": 0,
        "allocated": 0,
        "wallet_version": 0,
    }
    assert credit_action.after == {
        "available": 100,
        "allocated": 0,
        "wallet_version": 1,
    }
    serialized = json.dumps(
        [credit_action.before, credit_action.after], ensure_ascii=False
    )
    for forbidden in (customer.display_name, sensitive_email, sensitive_token):
        assert forbidden not in serialized

    monkeypatch.setattr(ManagerAction, "save", fail_save)
    debit_payload = {
        "operation": "debit",
        "amount": "40",
        "reason": "اصلاح موجودی",
        "expected_version": "1",
        "correlation_key": "trace-wallet-debit-110603",
    }
    failed_debit = client.post(url, debit_payload, secure=True)
    assert failed_debit.status_code == 503
    customer.refresh_from_db()
    assert customer.wallet_version == 1
    assert wallet_balance(customer) == WalletBalance(available=100, allocated=0)
    assert WalletGrant.objects.count() == 1
    assert WalletLedgerEntry.objects.count() == 1
    assert not ManagerAction.objects.filter(
        correlation_key="trace-wallet-debit-110603"
    ).exists()
    monkeypatch.undo()

    retried_debit = client.post(url, debit_payload, secure=True)
    assert retried_debit.status_code == 302
    customer.refresh_from_db()
    assert customer.wallet_version == 2
    assert wallet_balance(customer) == WalletBalance(available=60, allocated=0)
    debit_action = ManagerAction.objects.get(
        correlation_key="trace-wallet-debit-110603"
    )
    assert debit_action.manager_id == manager.pk
    assert debit_action.target_id == str(customer.pk)
    assert debit_action.before == {
        "available": 100,
        "allocated": 0,
        "wallet_version": 1,
    }
    assert debit_action.after == {
        "available": 60,
        "allocated": 0,
        "wallet_version": 2,
    }
