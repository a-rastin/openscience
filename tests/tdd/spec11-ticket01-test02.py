import datetime
import json
import os

import pytest

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "openscience.test_settings")

import django

django.setup()

from django.contrib.auth import get_user_model  # noqa: E402
from django.contrib.sessions.models import Session  # noqa: E402
from django.test import Client  # noqa: E402
from django.urls import reverse  # noqa: E402
from django.utils import timezone  # noqa: E402

from access.models import Customer, ManagerSecondFactor  # noqa: E402
from audit.models import ManagerAction  # noqa: E402


def set_clock(tmp_path, monkeypatch, instant):
    path = tmp_path / "clock.json"
    path.write_text(
        json.dumps({"now": instant.isoformat().replace("+00:00", "Z")}),
        encoding="utf-8",
    )
    monkeypatch.setenv("OPENSCIENCE_CLOCK_FILE", str(path))


@pytest.mark.django_db
def test_mfa_throttling_locks_at_limit_recovers_after_delay_and_expired_session_is_rejected(
    tmp_path, monkeypatch, settings
):
    settings.MANAGER_MFA_MAX_FAILURES = 3
    settings.MANAGER_MFA_LOCKOUT_SECONDS = 120
    set_clock(
        tmp_path,
        monkeypatch,
        datetime.datetime(2026, 10, 1, 12, 0, tzinfo=datetime.UTC),
    )
    User = get_user_model()
    manager = User.objects.create_user(
        username="manager-110102",
        password="manager password 102",
        is_staff=True,
        is_superuser=True,
    )
    ManagerSecondFactor.objects.create(user=manager, secret="JBSWY3DPEHPK3PXP")
    customer = Customer.objects.create(telegram_id=110102, display_name="مشتری ۱۰۲")
    adjust_url = reverse(
        "admin:access_customer_adjust_wallet", args=[customer.pk]
    )
    client = Client()
    login = client.post(
        reverse("admin:login"),
        {"username": manager.username, "password": "manager password 102"},
        secure=True,
    )
    assert login.status_code == 302
    mfa_page = client.get("/admin/mfa/", secure=True)
    assert mfa_page.status_code == 200

    first = client.post("/admin/mfa/", {"code": "111111"}, secure=True)
    second = client.post("/admin/mfa/", {"code": "222222"}, secure=True)
    third = client.post("/admin/mfa/", {"code": "333333"}, secure=True)
    assert first.status_code == 403
    assert second.status_code == 403
    assert third.status_code == 429
    locked = client.post("/admin/mfa/", {"code": "674694"}, secure=True)
    assert locked.status_code == 429
    assert client.session.get("_auth_user_id") is None

    set_clock(
        tmp_path,
        monkeypatch,
        datetime.datetime(2026, 10, 1, 12, 2, 1, tzinfo=datetime.UTC),
    )
    recovered = client.post("/admin/mfa/", {"code": "703647"}, secure=True)
    assert recovered.status_code == 302
    assert client.get(reverse("admin:index"), secure=True).status_code == 200
    assert ManagerAction.objects.filter(
        manager=manager, operation="manager_sign_in"
    ).count() == 1

    session_key = client.cookies["sessionid"].value
    Session.objects.filter(session_key=session_key).update(
        expire_date=timezone.now() - datetime.timedelta(seconds=1)
    )
    assert client.get(reverse("admin:index"), secure=True).status_code == 302
    assert client.get(adjust_url, secure=True).status_code == 302
