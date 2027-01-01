import datetime
import json
import os
import re

import pytest

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "openscience.test_settings")

import django

django.setup()

from django.contrib.auth import get_user_model  # noqa: E402
from django.test import Client  # noqa: E402
from django.urls import reverse  # noqa: E402

from access.models import Customer, ManagerSecondFactor  # noqa: E402
from audit.models import ManagerAction  # noqa: E402
from wallet.models import WalletGrant, WalletLedgerEntry  # noqa: E402
from wallet.services import wallet_balance  # noqa: E402


def set_clock(tmp_path, monkeypatch, instant):
    path = tmp_path / "clock.json"
    path.write_text(
        json.dumps({"now": instant.isoformat().replace("+00:00", "Z")}),
        encoding="utf-8",
    )
    monkeypatch.setenv("OPENSCIENCE_CLOCK_FILE", str(path))


def csrf_from_page(client, path):
    page = client.get(path, secure=True)
    assert page.status_code == 200, page.status_code
    html = page.content.decode()
    token = re.search(
        r'name="csrfmiddlewaretoken" value="([^"]+)"', html
    ).group(1)
    return token


def csrf_post(client, path, data):
    token = csrf_from_page(client, path)
    payload = {"csrfmiddlewaretoken": token, **data}
    return client.post(
        path,
        payload,
        secure=True,
        HTTP_REFERER=f"https://testserver{path}",
    )


@pytest.mark.django_db
def test_forged_write_without_csrf_is_rejected_and_valid_write_uses_session_actor(
    tmp_path, monkeypatch
):
    set_clock(
        tmp_path,
        monkeypatch,
        datetime.datetime(2026, 10, 1, 12, 0, tzinfo=datetime.UTC),
    )
    User = get_user_model()
    actor = User.objects.create_user(
        username="csrf-manager-a-110104",
        password="actor manager password",
        is_staff=True,
        is_superuser=True,
    )
    other = User.objects.create_user(
        username="csrf-manager-b-110104",
        password="other manager password",
        is_staff=True,
        is_superuser=True,
    )
    ManagerSecondFactor.objects.create(user=actor, secret="JBSWY3DPEHPK3PXP")
    ManagerSecondFactor.objects.create(user=other, secret="GEZDGNBVGY3TQOJQ")
    customer = Customer.objects.create(
        telegram_id=110104, display_name="مشتری ۱۰۴"
    )
    adjust_url = reverse(
        "admin:access_customer_adjust_wallet", args=[customer.pk]
    )
    client = Client(enforce_csrf_checks=True)
    login_token = csrf_from_page(client, "/admin/login/")
    login = client.post(
        "/admin/login/",
        {
            "csrfmiddlewaretoken": login_token,
            "username": actor.username,
            "password": "actor manager password",
        },
        secure=True,
        HTTP_REFERER="https://testserver/admin/login/",
    )
    assert login.status_code == 302
    assert login["Location"].startswith("/admin/mfa/")
    mfa_token = csrf_from_page(client, "/admin/mfa/")
    verified = client.post(
        "/admin/mfa/",
        {"csrfmiddlewaretoken": mfa_token, "code": "674694"},
        secure=True,
        HTTP_REFERER="https://testserver/admin/mfa/",
    )
    assert verified.status_code == 302
    assert not verified["Location"].startswith("/admin/login/")

    write_fields = {
        "operation": "credit",
        "amount": "100",
        "reason": "بازگشت اعتبار",
        "expected_version": "0",
        "correlation_key": "csrf-key-110104",
    }
    missing = client.post(adjust_url, write_fields, secure=True)
    assert missing.status_code == 403
    token = csrf_from_page(client, adjust_url)
    invalid = client.post(
        adjust_url,
        {"csrfmiddlewaretoken": "forged", **write_fields},
        secure=True,
        HTTP_REFERER=f"https://testserver{adjust_url}",
    )
    assert invalid.status_code == 403
    customer.refresh_from_db()
    assert customer.wallet_version == 0
    assert wallet_balance(customer).available == 0
    assert not WalletGrant.objects.exists()
    assert not WalletLedgerEntry.objects.exists()
    assert not ManagerAction.objects.filter(operation="adjust_wallet").exists()

    valid = csrf_post(
        client,
        adjust_url,
        {
            **write_fields,
            "manager_id": str(other.pk),
            "actor": other.username,
            "manager": other.username,
            "user": other.username,
        },
    )
    assert valid.status_code == 302
    customer.refresh_from_db()
    assert wallet_balance(customer).available == 100
    action = ManagerAction.objects.get(operation="adjust_wallet")
    assert action.manager_id == actor.pk
    assert action.manager_id != other.pk
    assert action.correlation_key == "csrf-key-110104"
    assert action.target_type == "customer"
    assert action.target_id == str(customer.pk)
