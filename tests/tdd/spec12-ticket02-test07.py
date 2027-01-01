import os
import re
from pathlib import Path

import pytest

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "openscience.test_settings")

import django

django.setup()

from django.contrib.auth import get_user_model  # noqa: E402
from django.core.management import call_command  # noqa: E402
from django.test import Client  # noqa: E402

from access.models import Configuration, Customer, ManagerSecondFactor  # noqa: E402
from audit.models import ManagerAction  # noqa: E402
from catalog.models import Degree, Offering, Rate  # noqa: E402
from openscience.preflight import run_preflight  # noqa: E402
from orders.models import Order  # noqa: E402
from quotes.services import present_price_offer  # noqa: E402

ROOT = Path(__file__).resolve().parents[2]


class FakeTelegram:
    def __init__(self, webhook_url=""):
        self.webhook_url = webhook_url

    def get_me(self):
        return {"id": 9900001, "is_bot": True, "username": "shop_bot"}

    def get_chat_member(self, chat_id, user_id):
        return {"status": "administrator"}

    def send_document(self, chat_id, filename, content):
        return {"message_id": 1}

    def get_webhook_info(self):
        return {"url": self.webhook_url}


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
def test_redeploy_after_dashboard_rate_edit_preserves_710_offer_without_duplicates_and_one_receiver():
    config = Configuration.objects.get(pk=1)
    config.terms = "شرایط استفاده برای پیش‌بررسی"
    config.support_telegram = "@shop_support"
    config.support_email = "support@example.invalid"
    config.save(
        update_fields=["terms", "support_telegram", "support_email"]
    )
    manager = get_user_model().objects.create_user(
        username="manager-120207",
        password="unused-password",
        is_staff=True,
        is_superuser=True,
    )
    ManagerSecondFactor.objects.create(
        user=manager, secret="JBSWY3DPEHPK3PXP"
    )
    rate = Rate.objects.get(
        offering__key="thesis_proposal", degree__key="masters"
    )
    original_terms = (
        rate.rush_surcharge,
        rate.standard_days,
        rate.rush_days,
    )
    change_url = f"/admin/catalog/rate/{rate.pk}/change/"
    client = Client()
    client.force_login(manager)

    response = client.post(
        change_url,
        {
            "base_price": "710",
            "rush_surcharge": str(original_terms[0]),
            "standard_days": str(original_terms[1]),
            "rush_days": str(original_terms[2]),
            "version": str(rate.version),
            "correlation_key": "preflight-rate-edit-120207",
            "reason": "Launch preflight price change",
            "_save": "Save",
        },
        secure=True,
    )
    assert response.status_code == 302
    rate.refresh_from_db()
    assert rate.base_price == 710
    assert ManagerAction.objects.filter(
        correlation_key="preflight-rate-edit-120207",
        operation="update_rate",
    ).exists()
    dashboard = client.get(change_url, secure=True)
    assert dashboard.status_code == 200
    assert 'value="710"' in dashboard.content.decode()

    call_command("seed_catalog", verbosity=0)
    call_command("migrate", verbosity=0)
    call_command("seed_catalog", verbosity=0)
    rate.refresh_from_db()
    assert rate.base_price == 710
    assert Offering.objects.count() == 6
    assert Rate.objects.count() == 14
    assert (
        Rate.objects.values("offering_id", "degree_id").distinct().count()
        == 14
    )

    report = run_preflight(
        env=preflight_env(), telegram=FakeTelegram()
    )
    checks = {check.name: check for check in report.checks}
    assert report.ready is True
    assert checks["catalog"].passed is True
    assert checks["single_receiver"].passed is True

    customer = Customer.objects.create(
        telegram_id=120207, display_name="Preflight Customer 120207"
    )
    order = Order.objects.create(
        customer=customer,
        reference="preflight-redeploy-120207",
        title="Fresh Price Offer after redeploy",
        researcher_name="Researcher",
        offering="thesis_proposal",
        degree=Degree.objects.get(key="masters"),
        state="intake",
        intake_completed=True,
        version=1,
    )
    presented = present_price_offer(customer, order.reference)
    assert presented["price_offer"]["standard"] == {"total": 710, "days": 7}
    assert presented["price_offer"]["rush"] == {"total": 860, "days": 3}

    compose = (ROOT / "compose.yaml").read_text(encoding="utf-8")
    assert len(re.findall(r"^  poller:\s*$", compose, re.MULTILINE)) == 1
    assert "replicas:" not in compose

    webhook_report = run_preflight(
        env=preflight_env(),
        telegram=FakeTelegram(webhook_url="https://bot.example.invalid"),
    )
    webhook_checks = {
        check.name: check for check in webhook_report.checks
    }
    assert webhook_report.ready is False
    assert webhook_checks["single_receiver"].passed is False
    assert webhook_checks["single_receiver"].action
