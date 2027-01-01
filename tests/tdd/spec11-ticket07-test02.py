import os
from datetime import datetime, timedelta, timezone as datetime_timezone

import pytest

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "openscience.test_settings")

import django

django.setup()

from django.contrib.auth import get_user_model  # noqa: E402
from django.test import Client  # noqa: E402
from django.urls import reverse  # noqa: E402

from access.models import Configuration, Customer  # noqa: E402
from outbox.dispatch import lease_due_work  # noqa: E402
from outbox.models import NotificationPolicy, OutboxWork  # noqa: E402


@pytest.mark.django_db
def test_policy_saves_persian_message_recipients_and_tehran_schedule_and_schedules_only_intended_recipients():
    manager = get_user_model().objects.create_user(
        username="manager-110702",
        password="unused-password",
        is_staff=True,
        is_superuser=True,
    )
    recipient = Customer.objects.create(
        telegram_id=110702, display_name="Intended Recipient 110702"
    )
    other = Customer.objects.create(
        telegram_id=110703, display_name="Unintended Recipient 110703"
    )
    client = Client()
    client.force_login(manager)
    policy = NotificationPolicy.objects.get(pk=1)
    url = reverse("admin:outbox_notificationpolicy_change", args=[1])
    message = "پیام فارسی آزمایشی ۱۱۰۷۰۲ برای مشتریان انتخاب‌شده."
    response = client.post(
        url,
        {
            "message": message,
            "recipients": [str(recipient.pk)],
            "scheduled_at": "1404/01/10 09:00",
            "optional_notifications_enabled": "on",
            "readiness_enabled": "on",
            "readiness_recipient": "customer",
            "version": str(policy.version),
            "correlation_key": "schedule-policy-110702",
            "reason": "Scheduled announcement",
        },
        secure=True,
    )
    assert response.status_code == 302
    policy.refresh_from_db()
    scheduled_at = datetime(2025, 3, 30, 5, 30, tzinfo=datetime_timezone.utc)
    assert policy.message == message
    assert policy.scheduled_at == scheduled_at
    assert policy.version == 2
    assert list(policy.recipients.values_list("pk", flat=True)) == [
        recipient.pk
    ]
    assert Configuration.objects.get(pk=1).optional_notifications_enabled is True

    reloaded = client.get(url, secure=True)
    assert reloaded.status_code == 200
    html = reloaded.content.decode()
    assert 'dir="rtl"' in html
    assert message in html
    assert "۱۴۰۴/۰۱/۱۰ ۰۹:۰۰" in html

    work = OutboxWork.objects.get(
        work_type="notification",
        effect_key=f"notification:policy:2:{recipient.pk}",
    )
    assert work.next_retry_at == scheduled_at
    assert work.payload["telegram_id"] == recipient.telegram_id
    assert work.payload["customer_id"] == recipient.pk
    assert work.payload["text"] == message
    assert work.payload["optional"] is True
    assert not OutboxWork.objects.filter(
        payload__telegram_id=other.telegram_id
    ).exists()

    before_ids, _ = lease_due_work(
        now=scheduled_at - timedelta(seconds=1)
    )
    assert work.pk not in before_ids
    due_ids, _ = lease_due_work(now=scheduled_at)
    assert due_ids == [work.pk]
