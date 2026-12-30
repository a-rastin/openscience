import datetime

import pytest

from outbox.models import OutboxWork
from outbox.worker import claim_work, process_outbox_work

NOW = datetime.datetime(2027, 1, 2, 10, 0, tzinfo=datetime.UTC)
DUE = NOW + datetime.timedelta(seconds=30)


class RecordingTelegram:
    def __init__(self):
        self.calls = []

    def send_message(self, chat_id, text):
        self.calls.append((chat_id, text))
        return {"message_id": 1}


@pytest.mark.django_db
def test_worker_rejects_claim_before_persisted_retry_deadline():
    work = OutboxWork.objects.create(
        work_type="notification",
        effect_key="notification:retry-deadline-870401",
        target_version=1,
        payload={"telegram_id": 870401, "text": "پیام"},
        next_retry_at=DUE,
    )

    token, claimed = claim_work(work.id, now=NOW)
    assert token is None
    assert claimed.claim_token is None
    assert claimed.lease_expires_at is None

    token, claimed = claim_work(work.id, now=DUE)
    assert token is not None
    assert claimed.claim_token == token


@pytest.mark.django_db
def test_delayed_celery_message_cannot_execute_work_before_retry_deadline():
    work = OutboxWork.objects.create(
        work_type="notification",
        effect_key="notification:retry-deadline-870402",
        target_version=1,
        payload={"telegram_id": 870402, "text": "پیام"},
        next_retry_at=DUE,
    )
    telegram = RecordingTelegram()

    early = process_outbox_work(work.id, telegram=telegram, now=NOW)
    assert telegram.calls == []
    assert early.status == "pending"
    assert early.claim_token is None
    assert early.completed_at is None

    due = process_outbox_work(work.id, telegram=telegram, now=DUE)
    assert telegram.calls == [(870402, "پیام")]
    assert due.status == "completed"
