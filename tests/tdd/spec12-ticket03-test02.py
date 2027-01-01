import os

import pytest

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "openscience.test_settings")

import django

django.setup()

from openscience.launch_workflows import run_launch_workflows  # noqa: E402
from orders.models import Order  # noqa: E402
from outbox.models import OutboxWork, RefundPortion  # noqa: E402
from payments.models import PaymentObligation, PaymentReceipt  # noqa: E402
from wallet.models import WalletGrant, WalletLedgerEntry  # noqa: E402


class RecordingTelegram:
    def __init__(self):
        self.uploads = []
        self.messages = []
        self.refunds = []

    def send_document_bytes(self, chat_id, filename, content, *, caption=None):
        self.uploads.append((str(chat_id), filename, content, caption))
        return {"ok": True, "result": {"message_id": 1, "date": 1798722000}}

    def send_message(self, chat_id, text):
        self.messages.append((str(chat_id), text))
        return {"ok": True, "result": {"message_id": 1}}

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
        "DEPLOYMENT_VERSION": "launch-test-02",
    }


@pytest.mark.django_db
def test_declining_mixed_deposit_restores_scope_and_runs_one_external_refund(
    settings,
):
    settings.PUBLIC_CHANNEL_JOIN_URL = "https://t.me/launch_test_channel"
    telegram = RecordingTelegram()
    env = launch_env()

    report = run_launch_workflows(
        env=env,
        telegram=telegram,
        only=["mixed_decline_refund"],
        version="launch-test-02",
    )

    output = "\n".join(report.output_lines())
    assert report.ready is True
    assert "PASS mixed_decline_refund" in output
    assert "deployment_version: launch-test-02" in output
    for expected in (
        "dashboard_decline=true",
        "order_state=declined",
        "wallet_restored=100",
        "wallet_restored_scope_preserved=true",
        "external_refund_completed=325",
        "external_refund_calls=1",
        "refund_total=425",
        "deposit_status=refunded",
        "no_fulfillment=true",
        "bot_refund_message=true",
    ):
        assert expected in output
    for secret in (
        env["TELEGRAM_BOT_TOKEN"],
        env["BOT_API_TOKEN"],
        env["SECRET_KEY"],
        env["PUBLIC_CHANNEL_ID"],
        env["STAFF_CHANNEL_ID"],
        "Launch Decline Customer",
        "launch-charge-",
        "Launch mixed decline order",
        "Launch researcher",
    ):
        assert secret not in output

    order = Order.objects.get()
    assert order.state == "declined"
    deposit = PaymentObligation.objects.get(
        quote__order=order, kind="deposit"
    )
    final = PaymentObligation.objects.get(
        quote__order=order, kind="final_payment"
    )
    assert deposit.status == "refunded"
    assert final.status == "unpaid"
    grant = WalletGrant.objects.get(customer=order.customer)
    assert grant.amount == 100
    assert grant.offering_scope == ["thesis"]
    assert (
        WalletLedgerEntry.objects.filter(
            customer=order.customer, grant=grant, amount__gt=0
        ).count()
        == 2
    )
    portions = list(
        RefundPortion.objects.filter(work__work_type="refund").order_by(
            "amount"
        )
    )
    assert [(portion.amount, portion.status) for portion in portions] == [
        (100, "completed"),
        (325, "completed"),
    ]
    assert PaymentReceipt.objects.get().amount == 325
    work = OutboxWork.objects.get(work_type="refund")
    assert work.status == "completed"
    assert not OutboxWork.objects.filter(work_type="file_release").exists()
    assert len(telegram.refunds) == 1
