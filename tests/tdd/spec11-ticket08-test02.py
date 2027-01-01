import logging
import os
from datetime import datetime, timedelta, timezone as datetime_timezone

import pytest

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "openscience.test_settings")

import django

django.setup()

from django.contrib.auth import get_user_model  # noqa: E402
from django.test import Client  # noqa: E402
from django.urls import reverse  # noqa: E402

from access.models import Customer  # noqa: E402
from orders.services import format_tehran_datetime  # noqa: E402
from outbox.models import NotificationAttempt, OutboxWork  # noqa: E402
from outbox.telegram import TelegramError  # noqa: E402
from outbox.worker import process_outbox_work  # noqa: E402

NOW = datetime(2027, 1, 1, 10, 0, tzinfo=datetime_timezone.utc)
NEXT = NOW + timedelta(seconds=5)


class RecordingTelegram:
    def __init__(self):
        self.messages = []

    def send_message(self, telegram_id, text):
        self.messages.append((telegram_id, text))
        return {"ok": True, "result": {"message_id": len(self.messages)}}


class TransientTelegram:
    def send_message(self, telegram_id, text):
        raise TelegramError(
            "telegram request failed",
            status_code=500,
            reason="telegram_server_error",
        )


@pytest.mark.django_db
def test_notification_attempt_history_shows_recipient_times_outcomes_and_safe_details(caplog):
    manager = get_user_model().objects.create_user(
        username="manager-110802",
        password="unused-password",
        is_staff=True,
        is_superuser=True,
    )
    customer = Customer.objects.create(
        telegram_id=110802,
        display_name="Inspection Customer 110802",
    )
    pending_customer = Customer.objects.create(
        telegram_id=110803,
        display_name="Pending Customer 110803",
    )
    secret_text = "PRIVATE-NOTICE-110802"
    effect_key = "notification:inspect:110802"
    work = OutboxWork.objects.create(
        work_type="notification",
        effect_key=effect_key,
        target_version=1,
        payload={
            "customer_id": customer.pk,
            "telegram_id": customer.telegram_id,
            "text": secret_text,
        },
        next_retry_at=NOW,
    )
    pending_work = OutboxWork.objects.create(
        work_type="notification",
        effect_key="notification:inspect-pending:110803",
        target_version=1,
        payload={
            "customer_id": pending_customer.pk,
            "telegram_id": pending_customer.telegram_id,
            "text": "PRIVATE-NOTICE-110803",
        },
        next_retry_at=NOW + timedelta(hours=1),
    )
    client = Client()
    client.force_login(manager)
    token = "test-telegram-bot-token"
    caplog.set_level(logging.DEBUG)

    failed = process_outbox_work(work.pk, telegram=TransientTelegram(), now=NOW)
    assert failed.status == "pending"
    assert failed.attempt_count == 1
    assert failed.failure_reason == "telegram_server_error"
    assert failed.next_retry_at == NEXT
    attempts = list(
        NotificationAttempt.objects.filter(work=work).order_by("id")
    )
    assert len(attempts) == 1
    failure = attempts[0]
    assert failure.recipient_telegram_id == customer.telegram_id
    assert failure.customer_id == customer.pk
    assert failure.attempted_at == NOW
    assert failure.outcome == "failed"
    assert failure.failure_reason == "telegram_server_error"
    assert failure.next_retry_at == NEXT

    list_url = reverse("admin:outbox_outboxwork_changelist")
    failed_page = client.get(list_url, {"q": effect_key}, secure=True)
    assert failed_page.status_code == 200
    failed_html = failed_page.content.decode()
    assert str(customer.telegram_id) in failed_html
    assert "failed" in failed_html.lower()
    assert "telegram_server_error" in failed_html
    assert format_tehran_datetime(NEXT, include_seconds=True) in failed_html
    assert secret_text not in failed_html
    assert token not in failed_html
    pending_page = client.get(
        list_url,
        {"q": "notification:inspect-pending:110803"},
        secure=True,
    )
    assert pending_page.status_code == 200
    pending_html = pending_page.content.decode()
    assert str(pending_customer.telegram_id) in pending_html
    assert "pending" in pending_html.lower()
    assert "PRIVATE-NOTICE-110803" not in pending_html

    completed = process_outbox_work(
        work.pk, telegram=RecordingTelegram(), now=NEXT
    )
    assert completed.status == "completed"
    assert completed.attempt_count == 2
    assert completed.failure_reason == ""
    assert completed.outcome["state"] == "succeeded"
    attempts = list(
        NotificationAttempt.objects.filter(work=work).order_by("id")
    )
    assert [attempt.outcome for attempt in attempts] == ["failed", "succeeded"]
    success = attempts[1]
    assert success.recipient_telegram_id == customer.telegram_id
    assert success.attempted_at == NEXT
    assert success.failure_reason == ""
    assert success.next_retry_at is None

    attempts_url = reverse("admin:outbox_notificationattempt_changelist")
    attempts_page = client.get(attempts_url, {"q": effect_key}, secure=True)
    assert attempts_page.status_code == 200
    attempts_html = attempts_page.content.decode()
    assert "failed" in attempts_html.lower()
    assert "succeeded" in attempts_html.lower()
    assert "telegram_server_error" in attempts_html
    assert str(customer.telegram_id) in attempts_html
    assert format_tehran_datetime(NOW, include_seconds=True) in attempts_html
    assert format_tehran_datetime(NEXT, include_seconds=True) in attempts_html
    assert secret_text not in attempts_html
    assert token not in attempts_html

    completed_page = client.get(
        list_url, {"q": effect_key}, secure=True
    )
    completed_html = completed_page.content.decode()
    assert "completed" in completed_html.lower()
    assert "failed" in completed_html.lower()
    assert str(customer.telegram_id) in completed_html
    assert secret_text not in completed_html
    assert token not in completed_html
    detail = client.get(
        reverse("admin:outbox_outboxwork_change", args=[work.pk]),
        secure=True,
    )
    assert detail.status_code == 200
    detail_html = detail.content.decode()
    assert "telegram_server_error" in detail_html
    assert "succeeded" in detail_html.lower()
    assert "failed" in detail_html.lower()
    assert secret_text not in detail_html
    assert token not in detail_html
    assert secret_text not in caplog.text
    assert token not in caplog.text
    assert pending_work.pk != work.pk
