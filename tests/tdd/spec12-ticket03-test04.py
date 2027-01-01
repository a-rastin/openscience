import os

import pytest

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "openscience.test_settings")

import django

django.setup()

from django.core.management import call_command  # noqa: E402

from access.models import Customer  # noqa: E402
from openscience.launch_workflows import run_launch_workflows  # noqa: E402
from orders.models import Order  # noqa: E402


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


class FailingTelegram(RecordingTelegram):
    def send_document_bytes(self, chat_id, filename, content, *, caption=None):
        raise RuntimeError("simulated Telegram send failure")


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
        "DEPLOYMENT_VERSION": "launch-test-04",
    }


@pytest.mark.django_db
def test_production_stop_failure_recording_and_selective_rerun_with_redacted_evidence(
    settings, tmp_path
):
    settings.PRIVATE_DOCUMENT_ROOT = tmp_path / "private-documents"
    settings.STAFF_CHANNEL_ID = "-1002222222222"
    settings.PRIVATE_CHANNEL_ID = "-1002222222222"
    settings.PUBLIC_CHANNEL_JOIN_URL = "https://t.me/launch_test_channel"
    call_command("seed_catalog", verbosity=0)
    env = launch_env()

    telegram = RecordingTelegram()
    stopped = run_launch_workflows(
        env={**env, "OPENSCIENCE_ENV": "production"},
        telegram=telegram,
        only=["paid_delivery_membership"],
        version="prod-stop-04",
    )
    stopped_output = "\n".join(stopped.output_lines())
    assert stopped.ready is False
    assert stopped.checks[0].name == "isolation"
    assert "FAIL isolation" in stopped_output
    assert "stopped: production resources selected" in stopped_output
    assert "action:" in stopped_output
    assert "Launch workflows: failed" in stopped_output
    assert not Customer.objects.exists()
    assert not Order.objects.exists()
    assert telegram.uploads == []
    assert telegram.refunds == []
    for secret in (
        env["TELEGRAM_BOT_TOKEN"],
        env["BOT_API_TOKEN"],
        env["SECRET_KEY"],
        env["PUBLIC_CHANNEL_ID"],
        env["STAFF_CHANNEL_ID"],
    ):
        assert secret not in stopped_output

    failing = FailingTelegram()
    failed = run_launch_workflows(
        env=env,
        telegram=failing,
        only=["paid_delivery_membership"],
        version="launch-test-04",
    )
    failed_output = "\n".join(failed.output_lines())
    assert failed.ready is False
    assert len(failed.checks) == 1
    assert failed.checks[0].name == "paid_delivery_membership"
    assert failed.checks[0].outcome == "failed"
    assert "FAIL paid_delivery_membership" in failed_output
    assert "outcome: failed" in failed_output
    assert "--check paid_delivery_membership" in failed_output
    assert "Launch workflows: failed" in failed_output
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
        assert secret not in failed_output

    evidence_path = tmp_path / "failed-evidence.txt"
    failed.write_evidence(evidence_path)
    evidence_text = evidence_path.read_text(encoding="utf-8")
    assert evidence_text == failed_output + "\n"
    for secret in (
        env["TELEGRAM_BOT_TOKEN"],
        env["BOT_API_TOKEN"],
        env["PUBLIC_CHANNEL_ID"],
        env["STAFF_CHANNEL_ID"],
        "Launch Delivery Customer",
        "launch-workflow-original-marker",
    ):
        assert secret not in evidence_text

    working = RecordingTelegram()
    rerun = run_launch_workflows(
        env=env,
        telegram=working,
        only=["paid_delivery_membership"],
        version="launch-test-04",
    )
    rerun_output = "\n".join(rerun.output_lines())
    assert rerun.ready is True
    assert "PASS paid_delivery_membership" in rerun_output
    assert "outcome: completed" in rerun_output
    assert "Launch workflows: passed" in rerun_output
    assert len(working.uploads) >= 2
