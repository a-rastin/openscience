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

from access.models import Customer, ManagerSecondFactor  # noqa: E402


def set_clock(tmp_path, monkeypatch, instant):
    path = tmp_path / "clock.json"
    path.write_text(
        json.dumps({"now": instant.isoformat().replace("+00:00", "Z")}),
        encoding="utf-8",
    )
    monkeypatch.setenv("OPENSCIENCE_CLOCK_FILE", str(path))


def sign_in(client, username, password, code):
    password_step = client.post(
        reverse("admin:login"),
        {"username": username, "password": password},
        secure=True,
    )
    assert password_step.status_code == 302
    assert password_step["Location"].startswith("/admin/mfa/")
    verified = client.post("/admin/mfa/", {"code": code}, secure=True)
    assert verified.status_code == 302
    return verified


@pytest.mark.django_db
def test_two_named_managers_have_full_access_with_secure_httponly_cookies_and_logout_invalidates_session(
    tmp_path, monkeypatch
):
    set_clock(
        tmp_path,
        monkeypatch,
        datetime.datetime(2026, 10, 1, 12, 0, tzinfo=datetime.UTC),
    )
    User = get_user_model()
    first = User.objects.create_user(
        username="named-manager-a-110103",
        password="first manager password",
        is_staff=True,
        is_superuser=True,
    )
    second = User.objects.create_user(
        username="named-manager-b-110103",
        password="second manager password",
        is_staff=True,
        is_superuser=True,
    )
    ManagerSecondFactor.objects.create(
        user=first, secret="JBSWY3DPEHPK3PXP"
    )
    ManagerSecondFactor.objects.create(
        user=second, secret="GEZDGNBVGY3TQOJQ"
    )
    customer = Customer.objects.create(
        telegram_id=110103, display_name="مشتری ۱۰۳"
    )
    adjust_url = reverse(
        "admin:access_customer_adjust_wallet", args=[customer.pk]
    )
    protected_pages = [
        reverse("admin:index"),
        reverse("admin:access_customer_changelist"),
        reverse("admin:catalog_rate_changelist"),
        reverse("admin:revisions_revision_changelist"),
        adjust_url,
    ]

    client_a = Client()
    verified_a = sign_in(
        client_a, first.username, "first manager password", "674694"
    )
    session_cookie = verified_a.cookies["sessionid"]
    assert session_cookie["secure"] is True
    assert session_cookie["httponly"] is True
    assert session_cookie["samesite"] == "Lax"
    old_session_key = client_a.cookies["sessionid"].value
    for path in protected_pages:
        assert client_a.get(path, secure=True).status_code == 200, path

    client_b = Client()
    sign_in(client_b, second.username, "second manager password", "998630")
    for path in protected_pages:
        assert client_b.get(path, secure=True).status_code == 200, path

    logout = client_a.post("/admin/logout/", secure=True)
    assert logout.status_code in (200, 302)
    stale_client = Client()
    stale_client.cookies["sessionid"] = old_session_key
    assert stale_client.get(reverse("admin:index"), secure=True).status_code == 302
    assert stale_client.get(adjust_url, secure=True).status_code == 302
    assert client_b.get(reverse("admin:index"), secure=True).status_code == 200
