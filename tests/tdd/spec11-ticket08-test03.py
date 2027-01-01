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
from outbox.models import NotificationAttempt, NotificationPolicy, OutboxWork  # noqa: E402
from outbox.telegram import TelegramError  # noqa: E402
from outbox.worker import process_outbox_work  # noqa: E402

NOW = datetime(2027, 1, 1, 10, 0, tzinfo=datetime_timezone.utc)


class RecordingTelegram:
    def __init__(self):
        self.messages = []

    def send_message(self, telegram_id, text):
        self.messages.append((telegram_id, text))
        return {"ok": True, "result": {"message_id": len(self.messages)}}


class RateLimitedTelegram:
    def send_message(self, telegram_id, text):
        raise TelegramError(
            "telegram request failed",
            status_code=429,
            retry_after=30,
            reason="telegram_retry_after",
        )


class ServerErrorTelegram:
    def send_message(self, telegram_id, text):
        raise TelegramError(
            "telegram request failed",
            status_code=500,
            reason="telegram_server_error",
        )


@pytest.mark.django_db
def test_failure_retry_delay_exhaustion_and_manual_retry_preserve_outcomes_and_policy():
    manager = get_user_model().objects.create_user(
        username="manager-110804",
        password="unused-password",
        is_staff=True,
        is_superuser=True,
    )
    customer = Customer.objects.create(
        telegram_id=110804, display_name="Retry Customer 110804"
    )
    policy = NotificationPolicy.objects.get(pk=1)
    original_policy = {
        "message": policy.message,
        "scheduled_at": policy.scheduled_at,
        "readiness_enabled": policy.readiness_enabled,
        "readiness_recipient": policy.readiness_recipient,
        "version": policy.version,
        "recipients": list(
            policy.recipients.order_by("pk").values_list("pk", flat=True)
        ),
    }
    client = Client()
    client.force_login(manager)
    secret_text = "PRIVATE-RETRY-110804"
    delayed_work = OutboxWork.objects.create(
        work_type="notification",
        effect_key="notification:delay:110804",
        target_version=1,
        payload={
            "customer_id": customer.pk,
            "telegram_id": customer.telegram_id,
            "text": secret_text,
        },
        next_retry_at=NOW,
    )
    delayed = process_outbox_work(
        delayed_work.pk, telegram=RateLimitedTelegram(), now=NOW
    )
    assert delayed.status == "pending"
    assert delayed.attempt_count == 1
    assert delayed.failure_reason == "telegram_retry_after"
    assert delayed.next_retry_at == NOW + timedelta(seconds=30)
    too_early_telegram = RecordingTelegram()
    still_waiting = process_outbox_work(
        delayed_work.pk,
        telegram=too_early_telegram,
        now=NOW + timedelta(seconds=29),
    )
    assert still_waiting.status == "pending"
    assert still_waiting.attempt_count == 1
    assert too_early_telegram.messages == []
    delivered = process_outbox_work(
        delayed_work.pk,
        telegram=RecordingTelegram(),
        now=NOW + timedelta(seconds=30),
    )
    assert delivered.status == "completed"
    assert delivered.attempt_count == 2
    assert delivered.outcome["state"] == "succeeded"
    delayed_attempts = list(
        NotificationAttempt.objects.filter(work=delayed_work).order_by("id")
    )
    assert [attempt.outcome for attempt in delayed_attempts] == [
        "failed",
        "succeeded",
    ]
    assert delayed_attempts[0].failure_reason == "telegram_retry_after"
    assert delayed_attempts[0].next_retry_at == NOW + timedelta(seconds=30)
    assert delayed_attempts[1].next_retry_at is None

    exhausted_work = OutboxWork.objects.create(
        work_type="notification",
        effect_key="notification:exhaust:110804",
        target_version=1,
        payload={
            "customer_id": customer.pk,
            "telegram_id": customer.telegram_id,
            "text": secret_text,
        },
        next_retry_at=NOW,
    )
    now = NOW
    for _ in range(settings.OUTBOX_MAX_ATTEMPTS):
        failed = process_outbox_work(
            exhausted_work.pk, telegram=ServerErrorTelegram(), now=now
        )
        exhausted_work.refresh_from_db()
        if exhausted_work.status != "exhausted":
            now = exhausted_work.next_retry_at
    assert failed.status == "exhausted"
    assert failed.attempt_count == settings.OUTBOX_MAX_ATTEMPTS
    assert failed.failure_reason == "telegram_server_error"
    assert failed.completed_at is None
    assert failed.outcome is None
    exhausted_attempts = list(
        NotificationAttempt.objects.filter(work=exhausted_work).order_by("id")
    )
    assert len(exhausted_attempts) == settings.OUTBOX_MAX_ATTEMPTS
    assert {attempt.outcome for attempt in exhausted_attempts} == {"failed"}
    assert all(
        attempt.next_retry_at is not None
        for attempt in exhausted_attempts[:-1]
    )
    assert exhausted_attempts[-1].next_retry_at is None

    retry_url = reverse(
        "admin:outbox_outboxwork_retry_notification",
        args=[exhausted_work.pk],
    )
    list_url = reverse("admin:outbox_outboxwork_changelist")
    exhausted_page = client.get(
        list_url, {"q": "notification:exhaust:110804"}, secure=True
    )
    assert exhausted_page.status_code == 200
    exhausted_html = exhausted_page.content.decode()
    assert "exhausted" in exhausted_html.lower()
    assert "telegram_server_error" in exhausted_html
    assert str(customer.telegram_id) in exhausted_html
    assert secret_text not in exhausted_html
    assert retry_url in exhausted_html
    page = client.get(retry_url, secure=True)
    assert page.status_code == 200
    retried = client.post(
        retry_url,
        {
            "correlation_key": "manual-retry-exhausted-110804",
            "reason": "Recover exhausted notification",
        },
        secure=True,
    )
    assert retried.status_code == 302
    exhausted_work.refresh_from_db()
    assert exhausted_work.status == "pending"
    assert exhausted_work.failure_reason == ""
    assert exhausted_work.effect_key == "notification:exhaust:110804"
    assert exhausted_work.outcome is None
    assert OutboxWork.objects.filter(
        effect_key="notification:exhaust:110804"
    ).count() == 1
    policy.refresh_from_db()
    assert {
        "message": policy.message,
        "scheduled_at": policy.scheduled_at,
        "readiness_enabled": policy.readiness_enabled,
        "readiness_recipient": policy.readiness_recipient,
        "version": policy.version,
        "recipients": list(
            policy.recipients.order_by("pk").values_list("pk", flat=True)
        ),
    } == original_policy

    recovered = process_outbox_work(
        exhausted_work.pk,
        telegram=RecordingTelegram(),
        now=exhausted_work.next_retry_at,
    )
    assert recovered.status == "completed"
    assert recovered.attempt_count == settings.OUTBOX_MAX_ATTEMPTS + 1
    recovered_attempts = list(
        NotificationAttempt.objects.filter(work=exhausted_work).order_by("id")
    )
    assert [attempt.outcome for attempt in recovered_attempts] == [
        *(["failed"] * settings.OUTBOX_MAX_ATTEMPTS),
        "succeeded",
    ]
    assert recovered_attempts[0].failure_reason == "telegram_server_error"
    assert recovered_attempts[-1].next_retry_at is None
    policy.refresh_from_db()
    assert {
        "message": policy.message,
        "scheduled_at": policy.scheduled_at,
        "readiness_enabled": policy.readiness_enabled,
        "readiness_recipient": policy.readiness_recipient,
        "version": policy.version,
        "recipients": list(
            policy.recipients.order_by("pk").values_list("pk", flat=True)
        ),
    } == original_policy
