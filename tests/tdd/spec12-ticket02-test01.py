import os

import pytest

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "openscience.test_settings")

import django

django.setup()

from django.contrib.auth import get_user_model  # noqa: E402

from access.models import Configuration, ManagerSecondFactor  # noqa: E402
from openscience.preflight import run_preflight  # noqa: E402


class FakeTelegram:
    def __init__(self, status="member"):
        self.status = status
        self.member_calls = []
        self.documents = []

    def get_me(self):
        return {"id": 9900001, "is_bot": True, "username": "shop_bot"}

    def get_chat_member(self, chat_id, user_id):
        self.member_calls.append((str(chat_id), int(user_id)))
        return {"status": self.status}

    def send_document(self, chat_id, filename, content):
        self.documents.append((str(chat_id), filename, content))
        return {"message_id": 1}

    def get_webhook_info(self):
        return {"url": ""}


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


def configure_shop_contacts():
    config = Configuration.objects.get(pk=1)
    config.terms = "شرایط استفاده برای پیش‌بررسی"
    config.support_telegram = "@shop_support"
    config.support_email = "support@example.invalid"
    config.save(
        update_fields=["terms", "support_telegram", "support_email"]
    )


def configure_manager():
    manager = get_user_model().objects.create_user(
        username="preflight-manager-120201",
        password="unused-password",
        is_staff=True,
        is_superuser=True,
    )
    ManagerSecondFactor.objects.create(
        user=manager, secret="JBSWY3DPEHPK3PXP"
    )
    return manager


@pytest.mark.django_db
def test_bot_without_public_channel_admin_fails_preflight_and_withholds_readiness():
    configure_shop_contacts()
    configure_manager()
    env = preflight_env()
    telegram = FakeTelegram(status="member")

    report = run_preflight(env=env, telegram=telegram)

    assert report.ready is False
    checks = {check.name: check for check in report.checks}
    assert checks["public_channel_admin"].passed is False
    assert "administrator" in checks["public_channel_admin"].action.lower()
    assert all(
        check.passed
        for name, check in checks.items()
        if name != "public_channel_admin"
    )
    assert telegram.member_calls == [("-1001111111111", 9900001)]
    assert telegram.documents
    assert telegram.documents[0][0] == "-1002222222222"
    assert telegram.documents[0][2]

    admin_telegram = FakeTelegram(status="administrator")
    ready = run_preflight(env=env, telegram=admin_telegram)
    assert ready.ready is True
    assert ready.checks
