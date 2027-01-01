import os
from datetime import timedelta

import pytest

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "openscience.test_settings")

import django

django.setup()

from django.core.management import call_command  # noqa: E402

from openscience.launch_workflows import run_launch_workflows  # noqa: E402
from orders.models import DeliverySend, Order  # noqa: E402
from outbox.models import OutboxWork  # noqa: E402
from payments.models import PaymentAttempt, PaymentObligation  # noqa: E402
from quotes.models import Quote  # noqa: E402
from revisions.models import Revision  # noqa: E402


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
        "DEPLOYMENT_VERSION": "launch-test-03",
    }


@pytest.mark.django_db
def test_free_revision_deadline_and_revised_delivery_without_another_final_payment(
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
        only=["free_revision_delivery"],
        version="launch-test-03",
    )

    output = "\n".join(report.output_lines())
    assert report.ready is True
    assert "PASS free_revision_delivery" in output
    assert "deployment_version: launch-test-03" in output
    for expected in (
        "free_revision_submitted=true",
        "revision_eligibility=free",
        "revision_confirmed_via_dashboard=true",
        "revision_deadline_hours_after_confirmation=96",
        "revised_archive_delivered=true",
        "same_order_delivered=true",
        "no_extra_final_payment=true",
        "staff_channel_mirror_sent=true",
        "original_delivery_preserved=true",
    ):
        assert expected in output
    for secret in (
        env["TELEGRAM_BOT_TOKEN"],
        env["BOT_API_TOKEN"],
        env["SECRET_KEY"],
        env["PUBLIC_CHANNEL_ID"],
        env["STAFF_CHANNEL_ID"],
        "Launch Free Revision Customer",
        "launch-workflow-original-marker",
        "launch-workflow-revised-marker",
        "Launch free revision text",
    ):
        assert secret not in output

    order = Order.objects.get()
    assert order.state == "delivered"
    revision = Revision.objects.get(order=order)
    assert revision.eligibility == "free"
    assert revision.fee == 0
    assert revision.status == "delivered"
    assert revision.confirmed_at is not None
    assert revision.due_at - revision.confirmed_at == timedelta(hours=96)
    assert order.revision_due_at == revision.due_at
    assert order.revision_confirmed_at == revision.confirmed_at
    quote = Quote.objects.get(order=order)
    assert quote.total == 400
    obligations = list(
        PaymentObligation.objects.filter(quote=quote)
        .order_by("kind")
        .values_list("kind", "amount", "status")
    )
    assert obligations == [
        ("deposit", 200, "paid"),
        ("final_payment", 200, "paid"),
    ]
    assert PaymentAttempt.objects.count() == 0
    sends = list(DeliverySend.objects.filter(order=order))
    assert len(sends) == 2
    assert (
        DeliverySend.objects.filter(
            order=order, file_reference__revision__isnull=True
        ).count()
        == 1
    )
    assert (
        DeliverySend.objects.filter(
            order=order, file_reference__revision=revision
        ).count()
        == 1
    )
    assert OutboxWork.objects.filter(
        work_type="file_release", status="completed"
    ).count() == 1
