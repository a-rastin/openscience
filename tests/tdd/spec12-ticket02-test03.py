import os

import pytest

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "openscience.test_settings")

import django

django.setup()

from django.contrib.auth import get_user_model  # noqa: E402

from access.models import Configuration, ManagerSecondFactor  # noqa: E402
from openscience.preflight import run_preflight  # noqa: E402


class FakeTelegram:
    def __init__(
        self,
        *,
        member_error=False,
        document_error=False,
        status="administrator",
    ):
        self.member_error = member_error
        self.document_error = document_error
        self.status = status
        self.documents = []

    def get_me(self):
        return {"id": 9900001, "is_bot": True, "username": "shop_bot"}

    def get_chat_member(self, chat_id, user_id):
        if self.member_error:
            raise RuntimeError("channel is inaccessible")
        return {"status": self.status}

    def send_document(self, chat_id, filename, content):
        if self.document_error:
            raise RuntimeError("private channel is inaccessible")
        self.documents.append((str(chat_id), filename, content))
        return {"message_id": 42}

    def get_webhook_info(self):
        return {"url": ""}


def configure_shop():
    config = Configuration.objects.get(pk=1)
    config.terms = "شرایط استفاده برای پیش‌بررسی"
    config.support_telegram = "@shop_support"
    config.support_email = "support@example.invalid"
    config.save(
        update_fields=["terms", "support_telegram", "support_email"]
    )
    manager = get_user_model().objects.create_user(
        username="preflight-manager-120203",
        password="unused-password",
        is_staff=True,
        is_superuser=True,
    )
    ManagerSecondFactor.objects.create(
        user=manager, secret="JBSWY3DPEHPK3PXP"
    )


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
def test_preflight_rejects_inaccessible_channels_and_records_private_access_review_and_copy():
    configure_shop()
    env = base_env()

    inaccessible_public = FakeTelegram(member_error=True)
    report = run_preflight(env=env, telegram=inaccessible_public)
    checks = by_name(report)
    assert report.ready is False
    assert checks["public_channel_admin"].passed is False
    assert checks["public_channel_admin"].action

    inaccessible_private = FakeTelegram(document_error=True)
    report = run_preflight(env=env, telegram=inaccessible_private)
    checks = by_name(report)
    assert report.ready is False
    assert checks["private_channel_copy"].passed is False
    assert checks["private_channel_copy"].action

    missing_review = dict(env)
    missing_review["PRIVATE_CHANNEL_ACCESS_REVIEW"] = ""
    report = run_preflight(env=missing_review, telegram=FakeTelegram())
    checks = by_name(report)
    assert report.ready is False
    assert checks["private_access_review"].passed is False
    assert checks["private_access_review"].action

    successful = FakeTelegram()
    report = run_preflight(env=env, telegram=successful)
    checks = by_name(report)
    assert report.ready is True
    assert checks["private_channel_copy"].passed is True
    assert checks["private_access_review"].passed is True
    assert len(successful.documents) == 1
    chat_id, filename, content = successful.documents[0]
    assert chat_id == "-1002222222222"
    assert filename == "preflight.txt"
    assert content
    assert b"preflight" in content.lower()
