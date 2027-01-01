import os
from datetime import datetime, timezone as datetime_timezone

import pytest

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "openscience.test_settings")

import django

django.setup()

from access.models import Customer  # noqa: E402
from outbox.models import (  # noqa: E402
    NotificationAttempt,
    NotificationPolicy,
    OutboxWork,
)
from outbox.worker import process_outbox_work  # noqa: E402

NOW = datetime(2027, 1, 1, 10, 0, tzinfo=datetime_timezone.utc)


class RecordingTelegram:
    def __init__(self):
        self.messages = []

    def send_message(self, telegram_id, text):
        self.messages.append((telegram_id, text))
        return {"ok": True, "result": {"message_id": len(self.messages)}}


@pytest.mark.django_db
def test_worker_skips_stale_policy_version_work_before_sending():
    customer = Customer.objects.create(
        telegram_id=110904, display_name="Superseded Recipient 110904"
    )
    policy = NotificationPolicy.objects.get(pk=1)
    policy.version = 2
    policy.save(update_fields=["version"])
    stale = OutboxWork.objects.create(
        work_type="notification",
        effect_key=f"notification:policy:1:{customer.pk}",
        target_version=1,
        payload={
            "policy_version": 1,
            "customer_id": customer.pk,
            "telegram_id": customer.telegram_id,
            "text": "پیام منقضی ۱۱۰۹۰۴",
            "optional": True,
        },
        next_retry_at=NOW,
    )
    current = OutboxWork.objects.create(
        work_type="notification",
        effect_key=f"notification:policy:2:{customer.pk}",
        target_version=2,
        payload={
            "policy_version": 2,
            "customer_id": customer.pk,
            "telegram_id": customer.telegram_id,
            "text": "پیام جاری ۱۱۰۹۰۴",
            "optional": True,
        },
        next_retry_at=NOW,
    )
    telegram = RecordingTelegram()

    skipped = process_outbox_work(stale.pk, telegram=telegram, now=NOW)
    assert skipped.status == "skipped"
    assert skipped.outcome == {
        "state": "skipped",
        "reason": "notification_policy_superseded",
    }
    assert telegram.messages == []
    assert NotificationAttempt.objects.filter(
        work=stale,
        outcome="skipped",
        failure_reason="notification_policy_superseded",
    ).exists()

    sent = process_outbox_work(current.pk, telegram=telegram, now=NOW)
    assert sent.status == "completed"
    assert telegram.messages == [
        (customer.telegram_id, "پیام جاری ۱۱۰۹۰۴")
    ]
