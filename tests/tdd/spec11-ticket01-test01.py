import datetime
import json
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


def set_clock(tmp_path, monkeypatch, instant):
    path = tmp_path / "clock.json"
    path.write_text(
        json.dumps({"now": instant.isoformat().replace("+00:00", "Z")}),
        encoding="utf-8",
    )
    monkeypatch.setenv("OPENSCIENCE_CLOCK_FILE", str(path))


@pytest.mark.django_db
def test_password_only_sign_in_cannot_open_dashboard_before_mfa(tmp_path, monkeypatch):
    set_clock(
        tmp_path,
        monkeypatch,
        datetime.datetime(2026, 10, 1, 12, 0, tzinfo=datetime.UTC),
    )
    User = get_user_model()
    manager = User.objects.create_user(
        username="manager-110101",
        password="correct horse battery staple",
        is_staff=True,
        is_superuser=True,
    )
    from access.models import ManagerSecondFactor

    ManagerSecondFactor.objects.create(
        user=manager,
        secret="JBSWY3DPEHPK3PXP",
    )
    customer = Customer.objects.create(telegram_id=110101, display_name="مشتری")
    adjust_url = reverse(
        "admin:access_customer_adjust_wallet", args=[customer.pk]
    )
    client = Client()

    anonymous = client.get(reverse("admin:index"), secure=True)
    assert anonymous.status_code == 302
    assert anonymous["Location"].startswith("/admin/login/")
    assert client.get(adjust_url, secure=True).status_code == 302

    password_only = client.post(
        reverse("admin:login"),
        {"username": manager.username, "password": "correct horse battery staple"},
        secure=True,
    )
    assert password_only.status_code == 302
    assert password_only["Location"].startswith("/admin/mfa/")
    assert client.session.get("_auth_user_id") is None
    assert client.get(reverse("admin:index"), secure=True).status_code == 302
    assert client.get(adjust_url, secure=True).status_code == 302

    mfa_page = client.get("/admin/mfa/", secure=True)
    assert mfa_page.status_code == 200
    assert 'name="code"' in mfa_page.content.decode()
    missing = client.post("/admin/mfa/", {}, secure=True)
    assert missing.status_code in (400, 403)
    invalid = client.post("/admin/mfa/", {"code": "000000"}, secure=True)
    assert invalid.status_code in (400, 403)
    assert client.session.get("_auth_user_id") is None
    assert client.get(reverse("admin:index"), secure=True).status_code == 302

    verified = client.post("/admin/mfa/", {"code": "674694"}, secure=True)
    assert verified.status_code == 302
    assert client.get(reverse("admin:index"), secure=True).status_code == 200
    assert client.get(adjust_url, secure=True).status_code == 200
    assert ManagerAction.objects.filter(operation="manager_sign_in").count() == 1
