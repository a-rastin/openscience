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
from audit.models import ManagerAction  # noqa: E402
from outbox.models import NotificationAttempt, OutboxWork  # noqa: E402
from outbox.telegram import TelegramError  # noqa: E402
from outbox.worker import process_outbox_work  # noqa: E402

NOW = datetime(2027, 1, 1, 10, 0, tzinfo=datetime_timezone.utc)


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


class ForbiddenTelegram:
    def send_message(self, telegram_id, text):
        raise AssertionError("recorded successful outcome must not send again")


@pytest.mark.django_db
def test_manual_retry_rejected_after_successful_outcome_preserves_recovery(
    monkeypatch,
):
    manager = get_user_model().objects.create_user(
        username="manager-111001",
        password="unused-password",
        is_staff=True,
        is_superuser=True,
    )
    customer = Customer.objects.create(
        telegram_id=111001, display_name="Outcome Customer 111001"
    )
    secret_text = "PRIVATE-OUTCOME-111001"
    work = OutboxWork.objects.create(
        work_type="notification",
        effect_key="notification:retry:111001",
        target_version=1,
        payload={
            "customer_id": customer.pk,
            "telegram_id": customer.telegram_id,
            "text": secret_text,
        },
        next_retry_at=NOW,
    )
    failed = process_outbox_work(
        work.pk, telegram=ServerErrorTelegram(), now=NOW
    )
    assert failed.status == "pending"
    assert failed.attempt_count == 1
    assert failed.failure_reason == "telegram_server_error"
    retry_time = failed.next_retry_at
    assert retry_time == NOW + timedelta(seconds=5)

    telegram = RecordingTelegram()

    def interrupt_completion(*_args, **_kwargs):
        raise RuntimeError("worker interrupted after outcome")

    with monkeypatch.context() as patch:
        patch.setattr(
            "outbox.worker.complete_work", interrupt_completion
        )
        with pytest.raises(RuntimeError, match="worker interrupted"):
            process_outbox_work(work.pk, telegram=telegram, now=retry_time)
    assert telegram.messages == [(customer.telegram_id, secret_text)]
    work.refresh_from_db()
    assert work.status == "pending"
    assert work.completed_at is None
    assert work.outcome["state"] == "succeeded"
    recorded_outcome = work.outcome
    attempts_before = list(
        NotificationAttempt.objects.filter(work=work).order_by("id")
    )
    assert [attempt.outcome for attempt in attempts_before] == [
        "failed",
        "succeeded",
    ]

    client = Client()
    client.force_login(manager)
    retry_url = reverse(
        "admin:outbox_outboxwork_retry_notification", args=[work.pk]
    )
    expired_time = work.lease_expires_at + timedelta(seconds=1)
    rejected = client.post(
        retry_url,
        {
            "correlation_key": "manual-retry-succeeded-outcome-111001",
            "reason": "Attempt manual retry after a recorded success",
        },
        secure=True,
    )
    assert rejected.status_code == 409
    work.refresh_from_db()
    assert work.status == "pending"
    assert work.completed_at is None
    assert work.outcome == recorded_outcome
    assert work.attempt_count == 1
    assert not ManagerAction.objects.filter(
        correlation_key="manual-retry-succeeded-outcome-111001"
    ).exists()
    assert list(
        NotificationAttempt.objects.filter(work=work).order_by("id")
    ) == attempts_before

    recovered = process_outbox_work(
        work.pk, telegram=ForbiddenTelegram(), now=expired_time
    )
    assert recovered.status == "completed"
    assert recovered.completed_at == expired_time
    assert recovered.attempt_count == 2
    assert recovered.outcome == recorded_outcome
    attempts_after = list(
        NotificationAttempt.objects.filter(work=work).order_by("id")
    )
    assert [attempt.outcome for attempt in attempts_after] == [
        "failed",
        "succeeded",
    ]
