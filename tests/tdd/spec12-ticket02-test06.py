import os
from io import StringIO

import pytest

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "openscience.test_settings")

import django

django.setup()

from django.contrib.auth import get_user_model  # noqa: E402
from django.core.management import call_command  # noqa: E402

from access.models import Configuration, ManagerSecondFactor  # noqa: E402
from catalog.models import Degree, Offering, Rate  # noqa: E402
from catalog.seed import INITIAL_OFFERINGS  # noqa: E402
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
def test_preflight_verifies_initial_six_offerings_and_masters_thesis_proposal_price_of_700():
    config = Configuration.objects.get(pk=1)
    config.terms = "شرایط استفاده برای پیش‌بررسی"
    config.support_telegram = "@shop_support"
    config.support_email = "support@example.invalid"
    config.save(
        update_fields=["terms", "support_telegram", "support_email"]
    )
    manager = get_user_model().objects.create_user(
        username="preflight-manager-120206",
        password="unused-password",
        is_staff=True,
        is_superuser=True,
    )
    ManagerSecondFactor.objects.create(
        user=manager, secret="JBSWY3DPEHPK3PXP"
    )

    out = StringIO()
    call_command("seed_catalog", stdout=out)
    assert "Catalog seeded (0 new rates)" in out.getvalue()
    assert Offering.objects.count() == 6
    assert set(Offering.objects.values_list("key", flat=True)) == {
        item["key"] for item in INITIAL_OFFERINGS
    }
    assert Rate.objects.count() == 14
    masters_proposal = Rate.objects.get(
        offering__key="thesis_proposal", degree__key="masters"
    )
    assert (
        masters_proposal.base_price,
        masters_proposal.rush_surcharge,
        masters_proposal.standard_days,
        masters_proposal.rush_days,
    ) == (700, 150, 7, 3)

    report = run_preflight(env=preflight_env(), telegram=FakeTelegram())
    checks = {check.name: check for check in report.checks}
    assert report.ready is True
    assert checks["catalog"].passed is True

    models = (
        Offering,
        Degree,
    )
    assert all(model.objects.count() > 0 for model in models)
    masters_proposal.delete()
    report = run_preflight(env=preflight_env(), telegram=FakeTelegram())
    checks = {check.name: check for check in report.checks}
    assert report.ready is False
    assert checks["catalog"].passed is False
    assert "seed_catalog" in checks["catalog"].action

    out = StringIO()
    call_command("seed_catalog", stdout=out)
    assert "Catalog seeded (1 new rates)" in out.getvalue()
    assert Rate.objects.count() == 14
    report = run_preflight(env=preflight_env(), telegram=FakeTelegram())
    assert report.ready is True
