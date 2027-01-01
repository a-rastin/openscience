import os
from datetime import datetime, timedelta, timezone as datetime_timezone

import pytest

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "openscience.test_settings")

import django

django.setup()

from django.contrib.auth import get_user_model  # noqa: E402
from django.test import Client  # noqa: E402
from django.urls import reverse  # noqa: E402
from django.utils import timezone  # noqa: E402

from access.models import Customer  # noqa: E402
from audit.models import ManagerAction  # noqa: E402
from outbox.models import NotificationAttempt, OutboxWork  # noqa: E402
from outbox.telegram import TelegramError  # noqa: E402
from outbox.worker import claim_work, process_outbox_work  # noqa: E402

NOW = datetime(2027, 1, 1, 10, 0, tzinfo=datetime_timezone.utc)
NEXT = NOW + timedelta(seconds=5)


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
        raise AssertionError("completed work must not send again")


@pytest.mark.django_db
def test_concurrent_retry_requests_and_worker_restart_cause_one_successful_send(
    monkeypatch,
):
    manager = get_user_model().objects.create_user(
        username="manager-110806",
        password="unused-password",
        is_staff=True,
        is_superuser=True,
    )
    customer = Customer.objects.create(
        telegram_id=110806, display_name="Concurrent Retry Customer 110806"
    )
    work = OutboxWork.objects.create(
        work_type="notification",
        effect_key="notification:concurrent:110806",
        target_version=1,
        payload={
            "customer_id": customer.pk,
            "telegram_id": customer.telegram_id,
            "text": "PRIVATE-CONCURRENT-110806",
        },
        next_retry_at=NOW,
    )
    failed = process_outbox_work(
        work.pk, telegram=ServerErrorTelegram(), now=NOW
    )
    assert failed.status == "pending"
    assert failed.attempt_count == 1
    assert failed.failure_reason == "telegram_server_error"
    assert failed.next_retry_at == NEXT
    claim_token, claimed = claim_work(
        work.pk, now=max(timezone.now(), NEXT), lease_seconds=60
    )
    assert claim_token is not None
    assert claimed.lease_expires_at is not None

    client = Client()
    client.force_login(manager)
    retry_url = reverse(
        "admin:outbox_outboxwork_retry_notification", args=[work.pk]
    )
    active = client.post(
        retry_url,
        {
            "correlation_key": "retry-active-110806",
            "reason": "Retry while another worker holds the lease",
        },
        secure=True,
    )
    assert active.status_code == 409
    work.refresh_from_db()
    assert work.claim_token == claim_token
    assert work.lease_expires_at == claimed.lease_expires_at
    assert work.attempt_count == 1
    assert not ManagerAction.objects.filter(
        correlation_key="retry-active-110806"
    ).exists()
    OutboxWork.objects.filter(pk=work.pk).update(
        lease_expires_at=None, claim_token=None
    )

    retried = client.post(
        retry_url,
        {
            "correlation_key": "retry-concurrent-110806",
            "reason": "Recover failed notification once",
        },
        secure=True,
    )
    assert retried.status_code == 302
    work.refresh_from_db()
    assert work.status == "pending"
    assert work.failure_reason == ""
    assert work.effect_key == "notification:concurrent:110806"
    assert work.attempt_count == 1
    assert OutboxWork.objects.filter(
        effect_key="notification:concurrent:110806"
    ).count() == 1
    retry_time = work.next_retry_at
    assert retry_time is not None

    duplicate = client.post(
        retry_url,
        {
            "correlation_key": "retry-concurrent-110806",
            "reason": "Recover failed notification once",
        },
        secure=True,
    )
    assert duplicate.status_code == 302
    assert ManagerAction.objects.filter(
        correlation_key="retry-concurrent-110806"
    ).count() == 1
    conflict = client.post(
        retry_url,
        {
            "correlation_key": "retry-concurrent-110806",
            "reason": "Changed reason for the same key",
        },
        secure=True,
    )
    assert conflict.status_code == 409
    different_key = client.post(
        retry_url,
        {
            "correlation_key": "retry-second-key-110806",
            "reason": "Second retry while queued",
        },
        secure=True,
    )
    assert different_key.status_code == 409
    assert not ManagerAction.objects.filter(
        correlation_key="retry-second-key-110806"
    ).exists()

    telegram = RecordingTelegram()

    def interrupt_completion(*_args, **_kwargs):
        raise RuntimeError("worker interrupted after outcome")

    with monkeypatch.context() as patch:
        patch.setattr(
            "outbox.worker.complete_work", interrupt_completion
        )
        with pytest.raises(RuntimeError, match="worker interrupted"):
            process_outbox_work(work.pk, telegram=telegram, now=retry_time)
    assert telegram.messages == [
        (customer.telegram_id, "PRIVATE-CONCURRENT-110806")
    ]
    work.refresh_from_db()
    assert work.status == "pending"
    assert work.completed_at is None
    assert work.outcome["state"] == "succeeded"
    assert work.lease_expires_at is not None
    first_outcome = work.outcome
    attempts = list(
        NotificationAttempt.objects.filter(work=work).order_by("id")
    )
    assert [attempt.outcome for attempt in attempts] == [
        "failed",
        "succeeded",
    ]
    success_attempted_at = attempts[-1].attempted_at

    restart_time = work.lease_expires_at + timedelta(seconds=1)
    recovered = process_outbox_work(
        work.pk, telegram=ForbiddenTelegram(), now=restart_time
    )
    assert recovered.status == "completed"
    assert recovered.completed_at == restart_time
    assert recovered.attempt_count == 2
    assert recovered.outcome == first_outcome
    attempts = list(
        NotificationAttempt.objects.filter(work=work).order_by("id")
    )
    assert [attempt.outcome for attempt in attempts] == [
        "failed",
        "succeeded",
    ]
    assert attempts[-1].attempted_at == success_attempted_at

    replayed = process_outbox_work(
        work.pk,
        telegram=ForbiddenTelegram(),
        now=restart_time + timedelta(seconds=30),
    )
    assert replayed.status == "completed"
    assert replayed.completed_at == restart_time
    assert replayed.attempt_count == 2
    assert replayed.outcome == first_outcome
    assert NotificationAttempt.objects.filter(work=work).count() == 2

    replay_retry = client.post(
        retry_url,
        {
            "correlation_key": "retry-concurrent-110806",
            "reason": "Recover failed notification once",
        },
        secure=True,
    )
    assert replay_retry.status_code == 302
    assert ManagerAction.objects.filter(
        correlation_key="retry-concurrent-110806"
    ).count() == 1
    work.refresh_from_db()
    assert work.status == "completed"
    assert work.attempt_count == 2
