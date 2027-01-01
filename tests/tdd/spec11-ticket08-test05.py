import json
import os
from datetime import datetime, timedelta, timezone as datetime_timezone

import pytest

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "openscience.test_settings")

import django

django.setup()

from django.conf import settings  # noqa: E402
from django.contrib.auth import get_user_model  # noqa: E402
from django.test import Client  # noqa: E402
from django.urls import reverse  # noqa: E402

from access.models import Customer  # noqa: E402
from audit.models import ManagerAction  # noqa: E402
from orders.models import DeliverySend, FileReference, Order  # noqa: E402
from orders.services import mark_order_ready  # noqa: E402
from outbox.models import NotificationAttempt, NotificationPolicy, OutboxWork  # noqa: E402
from outbox.telegram import TelegramError  # noqa: E402
from outbox.worker import process_outbox_work  # noqa: E402
from payments.models import PaymentAttempt, PaymentObligation, PaymentReceipt  # noqa: E402
from quotes.models import Quote  # noqa: E402

NOW = datetime(2027, 1, 2, 10, 0, tzinfo=datetime_timezone.utc)


class RecordingTelegram:
    def __init__(self):
        self.messages = []

    def send_message(self, telegram_id, text):
        self.messages.append((telegram_id, text))
        return {"ok": True, "result": {"message_id": len(self.messages)}}


class ServerErrorTelegram:
    def send_message(self, telegram_id, text):
        raise TelegramError(
            "telegram request failed",
            status_code=500,
            reason="telegram_server_error",
        )


@pytest.mark.django_db
def test_manual_readiness_retry_records_manager_and_correlation_key_without_touching_installments_or_delivery_evidence():
    manager = get_user_model().objects.create_user(
        username="manager-110807",
        password="unused-password",
        is_staff=True,
        is_superuser=True,
    )
    customer = Customer.objects.create(
        telegram_id=110807, display_name="Readiness Retry Customer 110807"
    )
    order = Order.objects.create(
        customer=customer,
        reference="ready-retry-110807",
        title="Readiness retry order",
        researcher_name="Researcher",
        state="accepted",
        offering="thesis_proposal",
        intake_completed=True,
        version=2,
    )
    quote = Quote.objects.create(
        order=order, option="standard", total=850, duration=10
    )
    deposit = PaymentObligation.objects.create(
        quote=quote, kind="deposit", amount=425, status="paid"
    )
    final_payment = PaymentObligation.objects.create(
        quote=quote, kind="final_payment", amount=425, status="paid"
    )
    attempt = PaymentAttempt.objects.create(
        customer=customer,
        purpose="deposit",
        obligation=deposit,
        reference="ready-attempt-110807",
        amount_due=425,
        credit_applied=0,
        external_amount=425,
        status="settled",
        expires_at=NOW + timedelta(minutes=30),
    )
    receipt = PaymentReceipt.objects.create(
        customer=customer,
        obligation=deposit,
        attempt=attempt,
        purpose="deposit",
        amount=425,
        credit_applied=0,
        invoice_payload="ready-payload-110807",
        telegram_payment_charge_id="ready-charge-110807",
        evidence={"ok": True},
    )
    archive = FileReference.objects.create(
        order=order,
        reference="ready-archive-110807",
        purpose="archive",
        available=True,
        version=2,
    )
    delivery_send = DeliverySend.objects.create(
        order=order,
        file_reference=archive,
        version=2,
        recipient_telegram_id=customer.telegram_id,
        message_id=77,
        sent_at=NOW,
    )
    mark_order_ready(
        order.pk,
        reviewed_version=2,
        actor=manager,
        correlation_key="ready-110807",
        reason="Mark order ready",
    )
    work = OutboxWork.objects.get(
        effect_key=f"notification:order_ready:{order.reference}"
    )
    notice_text = work.payload["text"]
    OutboxWork.objects.filter(pk=work.pk).update(next_retry_at=NOW)
    work.refresh_from_db()
    now = NOW
    for _ in range(settings.OUTBOX_MAX_ATTEMPTS):
        failed = process_outbox_work(
            work.pk, telegram=ServerErrorTelegram(), now=now
        )
        work.refresh_from_db()
        if work.status != "exhausted":
            now = work.next_retry_at
    assert failed.status == "exhausted"
    assert failed.effect_key == f"notification:order_ready:{order.reference}"

    def snapshot():
        order.refresh_from_db()
        quote.refresh_from_db()
        deposit.refresh_from_db()
        final_payment.refresh_from_db()
        attempt.refresh_from_db()
        receipt.refresh_from_db()
        delivery_send.refresh_from_db()
        policy = NotificationPolicy.objects.get(pk=1)
        return {
            "order": (order.state, order.version, order.due_at),
            "quote": (quote.option, quote.total, quote.duration),
            "obligations": [
                (
                    obligation.kind,
                    obligation.amount,
                    obligation.status,
                )
                for obligation in PaymentObligation.objects.filter(
                    quote=quote
                ).order_by("id")
            ],
            "attempt": (
                attempt.reference,
                attempt.status,
                attempt.amount_due,
                attempt.external_amount,
            ),
            "receipt": (
                receipt.amount,
                receipt.invoice_payload,
                receipt.telegram_payment_charge_id,
                receipt.evidence,
            ),
            "delivery_evidence": [
                (
                    send.version,
                    send.recipient_telegram_id,
                    send.message_id,
                    send.sent_at,
                )
                for send in DeliverySend.objects.filter(order=order).order_by(
                    "id"
                )
            ],
            "policy": (
                policy.message,
                policy.scheduled_at,
                policy.readiness_enabled,
                policy.readiness_recipient,
                policy.version,
            ),
        }

    before = snapshot()
    client = Client()
    client.force_login(manager)
    retry_url = reverse(
        "admin:outbox_outboxwork_retry_notification", args=[work.pk]
    )
    page = client.get(retry_url, secure=True)
    assert page.status_code == 200
    retried = client.post(
        retry_url,
        {
            "correlation_key": "retry-readiness-110807",
            "reason": "Manual recovery for customer@example.com token=secret-value",
        },
        secure=True,
    )
    assert retried.status_code == 302
    action = ManagerAction.objects.get(
        correlation_key="retry-readiness-110807"
    )
    assert action.manager_id == manager.pk
    assert action.operation == "retry_notification"
    assert action.target_type == "outbox_work"
    assert action.target_id == str(work.pk)
    assert action.before["status"] == "exhausted"
    assert action.after["status"] == "pending"
    assert action.before["effect_key"] == work.effect_key
    assert action.after["effect_key"] == work.effect_key
    assert "customer@example.com" not in action.reason
    assert "secret-value" not in action.reason
    serialized = json.dumps({"before": action.before, "after": action.after})
    assert notice_text not in serialized
    assert "text" not in action.before
    assert "text" not in action.after
    assert snapshot() == before
    work.refresh_from_db()
    assert work.status == "pending"
    assert work.effect_key == f"notification:order_ready:{order.reference}"
    assert OutboxWork.objects.filter(
        effect_key=f"notification:order_ready:{order.reference}"
    ).count() == 1

    telegram = RecordingTelegram()
    recovered = process_outbox_work(
        work.pk, telegram=telegram, now=work.next_retry_at
    )
    assert recovered.status == "completed"
    assert recovered.attempt_count == settings.OUTBOX_MAX_ATTEMPTS + 1
    assert telegram.messages == [(customer.telegram_id, notice_text)]
    attempts = list(
        NotificationAttempt.objects.filter(work=work).order_by("id")
    )
    assert [attempt.outcome for attempt in attempts] == [
        *(["failed"] * settings.OUTBOX_MAX_ATTEMPTS),
        "succeeded",
    ]
    assert snapshot() == before
