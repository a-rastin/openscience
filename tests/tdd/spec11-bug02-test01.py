import os
from datetime import datetime, timezone as datetime_timezone

import pytest

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "openscience.test_settings")

import django

django.setup()

from django.contrib.auth import get_user_model  # noqa: E402
from django.test import Client  # noqa: E402
from django.urls import reverse  # noqa: E402

from access.models import Customer  # noqa: E402
from outbox.models import NotificationPolicy, OutboxWork  # noqa: E402
from outbox.worker import process_outbox_work  # noqa: E402


class RecordingTelegram:
    def __init__(self):
        self.messages = []

    def send_message(self, telegram_id, text):
        self.messages.append((telegram_id, text))
        return {"ok": True, "result": {"message_id": len(self.messages)}}


@pytest.mark.django_db
def test_editing_pending_policy_supersedes_old_work_and_delivers_only_current_recipient():
    manager = get_user_model().objects.create_user(
        username="manager-110902",
        password="unused-password",
        is_staff=True,
        is_superuser=True,
    )
    first_recipient = Customer.objects.create(
        telegram_id=110902, display_name="Removed Recipient 110902"
    )
    second_recipient = Customer.objects.create(
        telegram_id=110903, display_name="Replacement Recipient 110903"
    )
    client = Client()
    client.force_login(manager)
    url = reverse("admin:outbox_notificationpolicy_change", args=[1])
    policy = NotificationPolicy.objects.get(pk=1)
    first_message = "پیام قدیمی ۱۱۰۹۰۲"
    first = client.post(
        url,
        {
            "message": first_message,
            "recipients": [str(first_recipient.pk)],
            "scheduled_at": "1404/01/10 09:00",
            "optional_notifications_enabled": "on",
            "readiness_enabled": "on",
            "readiness_recipient": "customer",
            "version": str(policy.version),
            "correlation_key": "policy-bug02-first-110902",
            "reason": "First scheduled message",
        },
        secure=True,
    )
    assert first.status_code == 302
    old_scheduled_at = datetime(
        2025, 3, 30, 5, 30, tzinfo=datetime_timezone.utc
    )
    old_work = OutboxWork.objects.get(
        work_type="notification",
        effect_key=f"notification:policy:2:{first_recipient.pk}",
    )
    assert old_work.status == "pending"

    second_message = "پیام اصلاح‌شده ۱۱۰۹۰۳"
    second = client.post(
        url,
        {
            "message": second_message,
            "recipients": [str(second_recipient.pk)],
            "scheduled_at": "1404/01/11 10:00",
            "optional_notifications_enabled": "on",
            "readiness_enabled": "on",
            "readiness_recipient": "customer",
            "version": "2",
            "correlation_key": "policy-bug02-second-110903",
            "reason": "Corrected message and recipient",
        },
        secure=True,
    )
    assert second.status_code == 302

    old_work.refresh_from_db()
    assert old_work.status == "skipped"
    assert old_work.completed_at is not None
    assert old_work.outcome == {
        "state": "skipped",
        "reason": "notification_policy_superseded",
    }
    new_work = OutboxWork.objects.get(
        work_type="notification",
        effect_key=f"notification:policy:3:{second_recipient.pk}",
    )
    assert not OutboxWork.objects.filter(
        effect_key=f"notification:policy:3:{first_recipient.pk}"
    ).exists()

    telegram = RecordingTelegram()
    processed_old = process_outbox_work(
        old_work.pk, telegram=telegram, now=old_scheduled_at
    )
    assert processed_old.status == "skipped"
    assert telegram.messages == []

    new_scheduled_at = datetime(
        2025, 3, 31, 6, 30, tzinfo=datetime_timezone.utc
    )
    delivered = process_outbox_work(
        new_work.pk, telegram=telegram, now=new_scheduled_at
    )
    assert delivered.status == "completed"
    assert telegram.messages == [
        (second_recipient.telegram_id, second_message)
    ]
