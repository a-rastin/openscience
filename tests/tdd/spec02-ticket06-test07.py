import datetime

import pytest

from outbox.models import OutboxWork
from outbox.worker import (
    claim_work,
    complete_work,
    process_outbox_work,
    record_work_outcome,
)

NOW = datetime.datetime(2026, 12, 31, 16, 0, tzinfo=datetime.UTC)
EXPIRED = NOW + datetime.timedelta(seconds=61)


class ForbiddenTelegram:
    def send_message(self, chat_id, text):
        raise AssertionError("recovery must not call Telegram again")

    def send_document(self, chat_id, document):
        raise AssertionError("recovery must not call Telegram again")

    def refund_stars(self, user_id, charge_id):
        raise AssertionError("recovery must not call Telegram again")


@pytest.mark.django_db
def test_completion_requires_a_durable_outcome():
    work = OutboxWork.objects.create(
        work_type="notification",
        effect_key="notification:completion-830607",
        target_version=1,
        payload={"telegram_id": 830607, "text": "پیام"},
    )
    token, claimed = claim_work(work.id, now=NOW)
    assert token is not None
    assert claimed.claim_token == token

    with pytest.raises(ValueError):
        complete_work(work.id, token=token, now=NOW)

    work.refresh_from_db()
    assert work.completed_at is None
    assert work.status == "pending"


@pytest.mark.django_db
def test_competing_claims_and_stale_tokens_cannot_overwrite_newer_outcome():
    work = OutboxWork.objects.create(
        work_type="notification",
        effect_key="notification:claim-830607",
        target_version=1,
        payload={"telegram_id": 830607, "text": "پیام"},
    )

    first_token, _ = claim_work(work.id, now=NOW)
    assert first_token is not None
    competing_token, _ = claim_work(work.id, now=NOW)
    assert competing_token is None

    recovered_token, claimed = claim_work(work.id, now=EXPIRED)
    assert recovered_token is not None
    assert claimed.claim_token == recovered_token

    assert (
        record_work_outcome(
            work.id,
            token=first_token,
            outcome={"state": "succeeded", "evidence": "stale"},
        )
        is None
    )
    recorded = record_work_outcome(
        work.id,
        token=recovered_token,
        outcome={"state": "succeeded", "evidence": "newer"},
    )
    assert recorded is not None
    completed = complete_work(work.id, token=recovered_token, now=EXPIRED)
    assert completed.status == "completed"

    assert (
        record_work_outcome(
            work.id,
            token=first_token,
            outcome={"state": "succeeded", "evidence": "stale"},
        )
        is None
    )
    after_stale = complete_work(work.id, token=first_token, now=EXPIRED)
    assert after_stale.outcome == {"state": "succeeded", "evidence": "newer"}
    assert after_stale.completed_at == EXPIRED
    assert after_stale.attempt_count == 1


@pytest.mark.django_db
def test_recovery_completes_saved_outcome_without_external_call():
    work = OutboxWork.objects.create(
        work_type="notification",
        effect_key="notification:recover-830607",
        target_version=1,
        payload={"telegram_id": 830607, "text": "پیام"},
    )
    token, _ = claim_work(work.id, now=NOW)
    saved = record_work_outcome(
        work.id,
        token=token,
        outcome={"state": "succeeded", "action": "send_message"},
    )
    assert saved is not None

    work.refresh_from_db()
    assert work.outcome == {"state": "succeeded", "action": "send_message"}
    assert work.completed_at is None

    recovered = process_outbox_work(
        work.id, telegram=ForbiddenTelegram(), now=EXPIRED
    )
    assert recovered.status == "completed"
    assert recovered.completed_at == EXPIRED
    assert recovered.attempt_count == 1
    assert recovered.outcome == {
        "state": "succeeded",
        "action": "send_message",
    }
