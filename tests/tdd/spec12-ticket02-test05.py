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

from access.models import Configuration, ManagerSecondFactor  # noqa: E402
from openscience.preflight import run_preflight  # noqa: E402


class FakeTelegram:
    def get_me(self):
        return {"id": 9900001, "is_bot": True, "username": "shop_bot"}

    def get_chat_member(self, chat_id, user_id):
        return {"status": "administrator"}

    def send_document(self, chat_id, filename, content):
        return {"message_id": 1}

    def get_webhook_info(self):
        return {"url": ""}


def set_clock(tmp_path, monkeypatch, instant):
    path = tmp_path / "clock.json"
    path.write_text(
        json.dumps({"now": instant.isoformat().replace("+00:00", "Z")}),
        encoding="utf-8",
    )
    monkeypatch.setenv("OPENSCIENCE_CLOCK_FILE", str(path))


def preflight_env():
    return {
        "TELEGRAM_BOT_TOKEN": "812345:secret-bot-token-value",
        "BOT_API_TOKEN": "secret-drf-token-value",
        "TELEGRAM_API_BASE_URL": "https://telegram.example.invalid",
        "PUBLIC_CHANNEL_ID": "-1001111111111",
        "PRIVATE_CHANNEL_ID": "-1002222222222",
        "STAFF_CHANNEL_ID": "-1002222222222",
        "SUPPORT_TELEGRAM_CONTACT": "@shop_support",
        "SUPPORT_EMAIL": "support@example.invalid",
        "PRIVATE_CHANNEL_ACCESS_REVIEW": (
            "Staff review 2027-01-01: access limited to bot and authorized staff"
        ),
    }


@pytest.mark.django_db
def test_preflight_requires_a_named_manager_who_can_sign_in_with_mfa(
    tmp_path, monkeypatch
):
    set_clock(
        tmp_path,
        monkeypatch,
        datetime.datetime(2026, 10, 1, 12, 0, tzinfo=datetime.UTC),
    )
    config = Configuration.objects.get(pk=1)
    config.terms = "شرایط استفاده برای پیش‌بررسی"
    config.support_telegram = "@shop_support"
    config.support_email = "support@example.invalid"
    config.save(
        update_fields=["terms", "support_telegram", "support_email"]
    )
    User = get_user_model()
    password = "named-manager-password-120205"
    secret = "JBSWY3DPEHPK3PXP"
    manager = User.objects.create_user(
        username="named-manager-120205",
        password=password,
        is_staff=True,
        is_superuser=True,
    )
    factor = ManagerSecondFactor.objects.create(user=manager, secret=secret)

    client = Client()
    password_step = client.post(
        reverse("admin:login"),
        {"username": manager.username, "password": password},
        secure=True,
    )
    assert password_step.status_code == 302
    assert password_step["Location"].startswith("/admin/mfa/")
    verified = client.post("/admin/mfa/", {"code": "674694"}, secure=True)
    assert verified.status_code == 302
    assert client.get(reverse("admin:index"), secure=True).status_code == 200

    report = run_preflight(env=preflight_env(), telegram=FakeTelegram())
    checks = {check.name: check for check in report.checks}
    assert report.ready is True
    assert checks["manager_mfa"].passed is True

    manager.is_active = False
    manager.save(update_fields=["is_active"])
    unusable = User.objects.create_user(
        username="unusable-manager-120205",
        password=None,
        is_staff=True,
        is_superuser=True,
    )
    unusable.set_unusable_password()
    unusable.save(update_fields=["password"])
    ManagerSecondFactor.objects.create(user=unusable, secret=secret)

    report = run_preflight(env=preflight_env(), telegram=FakeTelegram())
    checks = {check.name: check for check in report.checks}
    assert report.ready is False
    assert checks["manager_mfa"].passed is False
    assert checks["manager_mfa"].action
