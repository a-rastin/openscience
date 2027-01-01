import os

import pytest

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "openscience.test_settings")

import django

django.setup()

from access.models import Configuration  # noqa: E402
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


def base_env():
    return {
        "TELEGRAM_BOT_TOKEN": "812345:secret-bot-token-value",
        "BOT_API_TOKEN": "secret-drf-token-value",
        "TELEGRAM_API_BASE_URL": "https://telegram.example.invalid",
        "PUBLIC_CHANNEL_ID": "-1001111111111",
        "PRIVATE_CHANNEL_ID": "-1002222222222",
        "STAFF_CHANNEL_ID": "-1002222222222",
        "SUPPORT_TELEGRAM_CONTACT": "@private_support_handle",
        "SUPPORT_EMAIL": "private-support@example.invalid",
        "PRIVATE_CHANNEL_ACCESS_REVIEW": "private staff review note",
    }


def by_name(report):
    return {check.name: check for check in report.checks}


@pytest.mark.django_db
def test_preflight_rejects_missing_or_identical_credentials_and_channel_ids_without_leaking_values():
    config = Configuration.objects.get(pk=1)
    config.terms = "PRIVATE TERMS SENTINEL 120202"
    config.support_telegram = "@private_support_handle"
    config.support_email = "private-support@example.invalid"
    config.save(
        update_fields=["terms", "support_telegram", "support_email"]
    )
    env = base_env()

    missing = dict(env)
    missing["TELEGRAM_BOT_TOKEN"] = ""
    report = run_preflight(env=missing, telegram=FakeTelegram())
    checks = by_name(report)
    assert report.ready is False
    assert checks["credentials"].passed is False
    assert checks["credentials"].action

    identical_credentials = dict(env)
    identical_credentials["BOT_API_TOKEN"] = identical_credentials[
        "TELEGRAM_BOT_TOKEN"
    ]
    report = run_preflight(
        env=identical_credentials, telegram=FakeTelegram()
    )
    assert by_name(report)["credentials"].passed is False

    missing_channels = dict(env)
    missing_channels["PUBLIC_CHANNEL_ID"] = ""
    missing_channels["PRIVATE_CHANNEL_ID"] = ""
    missing_channels["STAFF_CHANNEL_ID"] = ""
    report = run_preflight(env=missing_channels, telegram=FakeTelegram())
    checks = by_name(report)
    assert checks["channels"].passed is False
    assert checks["channels"].action

    identical_channels = dict(env)
    identical_channels["PRIVATE_CHANNEL_ID"] = identical_channels[
        "PUBLIC_CHANNEL_ID"
    ]
    identical_channels["STAFF_CHANNEL_ID"] = identical_channels[
        "PUBLIC_CHANNEL_ID"
    ]
    report = run_preflight(
        env=identical_channels, telegram=FakeTelegram()
    )
    checks = by_name(report)
    assert report.ready is False
    assert checks["channels"].passed is False
    assert checks["channels"].action
    assert all(
        check.action for check in report.checks if not check.passed
    )

    output = "\n".join(report.output_lines())
    for secret in (
        env["TELEGRAM_BOT_TOKEN"],
        env["BOT_API_TOKEN"],
        env["PUBLIC_CHANNEL_ID"],
        env["PRIVATE_CHANNEL_ID"],
        env["SUPPORT_TELEGRAM_CONTACT"],
        env["SUPPORT_EMAIL"],
        env["PRIVATE_CHANNEL_ACCESS_REVIEW"],
        "PRIVATE TERMS SENTINEL 120202",
    ):
        assert secret not in output
    assert "Launch readiness: withheld" in output
