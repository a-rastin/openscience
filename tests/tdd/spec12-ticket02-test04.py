import os

import pytest

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "openscience.test_settings")

import django

django.setup()

from django.contrib.auth import get_user_model  # noqa: E402

from access.models import Configuration, ManagerSecondFactor  # noqa: E402
from bot.handlers import support_message  # noqa: E402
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


def prepare_support_configuration(terms, telegram, email):
    config = Configuration.objects.get(pk=1)
    config.terms = terms
    config.support_telegram = telegram
    config.support_email = email
    config.save(
        update_fields=["terms", "support_telegram", "support_email"]
    )
    return config


def base_env():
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


def by_name(report):
    return {check.name: check for check in report.checks}


@pytest.mark.django_db
def test_preflight_verifies_bot_terms_support_contacts_and_payment_help():
    manager = get_user_model().objects.create_user(
        username="preflight-manager-120204",
        password="unused-password",
        is_staff=True,
        is_superuser=True,
    )
    ManagerSecondFactor.objects.create(
        user=manager, secret="JBSWY3DPEHPK3PXP"
    )
    terms = "شرایط استفادهٔ فروشگاه برای پیش‌بررسی"
    prepare_support_configuration(
        terms, "@shop_support", "support@example.invalid"
    )
    env = base_env()

    report = run_preflight(env=env, telegram=FakeTelegram())
    checks = by_name(report)
    assert report.ready is True
    assert checks["terms"].passed is True
    assert checks["support_contacts"].passed is True
    assert checks["payment_help"].passed is True
    message = support_message(
        env["SUPPORT_TELEGRAM_CONTACT"], env["SUPPORT_EMAIL"]
    )
    assert "@shop_support" in message
    assert "support@example.invalid" in message

    prepare_support_configuration("", "@shop_support", "support@example.invalid")
    report = run_preflight(env=env, telegram=FakeTelegram())
    checks = by_name(report)
    assert report.ready is False
    assert checks["terms"].passed is False
    assert checks["terms"].action

    prepare_support_configuration(terms, "", "support@example.invalid")
    report = run_preflight(env=env, telegram=FakeTelegram())
    checks = by_name(report)
    assert checks["support_contacts"].passed is False
    assert checks["support_contacts"].action
    assert checks["payment_help"].passed is False
    assert checks["payment_help"].action

    prepare_support_configuration(
        terms, "@shop_support", "support@example.invalid"
    )
    mismatched = dict(env)
    mismatched["SUPPORT_EMAIL"] = "other-support@example.invalid"
    report = run_preflight(env=mismatched, telegram=FakeTelegram())
    checks = by_name(report)
    assert checks["support_contacts"].passed is False
    assert checks["support_contacts"].action
    assert checks["payment_help"].passed is False
    assert checks["payment_help"].action
