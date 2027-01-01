import os

import pytest

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "openscience.test_settings")

import django

django.setup()

from django.core.management import call_command  # noqa: E402

from openscience.launch_workflows import run_launch_workflows  # noqa: E402


class RecordingTelegram:
    def __init__(self):
        self.uploads = []
        self.messages = []
        self.refunds = []
        self.sequence = 0

    def send_document_bytes(self, chat_id, filename, content, *, caption=None):
        self.sequence += 1
        self.uploads.append((str(chat_id), filename, content, caption))
        return {
            "ok": True,
            "result": {
                "message_id": self.sequence,
                "date": int(__import__("time").time()),
            },
        }

    def send_message(self, chat_id, text):
        self.sequence += 1
        self.messages.append((str(chat_id), text))
        return {"ok": True, "result": {"message_id": self.sequence}}

    def refund_stars(self, user_id, telegram_payment_charge_id):
        self.refunds.append((str(user_id), telegram_payment_charge_id))
        return {"ok": True, "result": True}

    def get_star_transactions(self, *args, **kwargs):
        return []


def launch_env():
    return {
        "OPENSCIENCE_ENV": "test",
        "COMPOSE_PROJECT_NAME": "openscience-test",
        "TELEGRAM_BOT_TOKEN": "812345:launch-secret-bot-token",
        "BOT_API_TOKEN": "launch-secret-drf-token",
        "SECRET_KEY": "launch-secret-key",
        "PUBLIC_CHANNEL_ID": "-1001111111111",
        "PRIVATE_CHANNEL_ID": "-1002222222222",
        "STAFF_CHANNEL_ID": "-1002222222222",
        "SUPPORT_TELEGRAM_CONTACT": "@launch_support",
        "SUPPORT_EMAIL": "launch-support@example.invalid",
        "DEPLOYMENT_VERSION": "launch-test-01",
    }


@pytest.mark.django_db
def test_paid_customer_leaving_public_channel_before_zip_release_records_redacted_launch_evidence(
    settings, tmp_path
):
    settings.PRIVATE_DOCUMENT_ROOT = tmp_path / "private-documents"
    settings.STAFF_CHANNEL_ID = "-1002222222222"
    settings.PRIVATE_CHANNEL_ID = "-1002222222222"
    settings.PUBLIC_CHANNEL_JOIN_URL = "https://t.me/launch_test_channel"
    call_command("seed_catalog", verbosity=0)
    telegram = RecordingTelegram()
    env = launch_env()

    report = run_launch_workflows(
        env=env,
        telegram=telegram,
        only=["paid_delivery_membership"],
        version="launch-test-01",
    )

    output = "\n".join(report.output_lines())
    assert report.ready is True
    assert "Deployment version: launch-test-01" in output
    assert "PASS paid_delivery_membership" in output
    assert "outcome: completed" in output
    for expected in (
        "readiness_released_zip=false",
        "final_payment_settled=true",
        "membership_loss_blocked=true",
        "blocked_access_while_left=true",
        "no_delivery_timestamp_while_left=true",
        "rejoined_delivery_completed=true",
        "recipient_is_owner=true",
        "zip_bytes_match=true",
        "delivery_timestamp_recorded=true",
        "first_send_starts_free_revision_month=true",
        "revision_eligibility=free",
    ):
        assert expected in output
    assert "Launch workflows: passed" in output
    for secret in (
        env["TELEGRAM_BOT_TOKEN"],
        env["BOT_API_TOKEN"],
        env["SECRET_KEY"],
        env["PUBLIC_CHANNEL_ID"],
        env["STAFF_CHANNEL_ID"],
        "Launch Delivery Customer",
        "launch-delivery-",
        "launch-workflow-original-marker",
    ):
        assert secret not in output
    assert len(telegram.uploads) >= 2
