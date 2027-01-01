import os
from datetime import datetime, timezone as datetime_timezone

import pytest

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "openscience.test_settings")

import django

django.setup()

from django.contrib.auth import get_user_model  # noqa: E402
from django.test import Client  # noqa: E402
from django.urls import reverse  # noqa: E402

import orders.services as order_services  # noqa: E402
from access.models import Configuration, Customer  # noqa: E402
from audit.models import ManagerAction  # noqa: E402
from orders.models import FileReference, Order  # noqa: E402
from outbox.models import NotificationPolicy, OutboxWork  # noqa: E402
from outbox.worker import process_outbox_work  # noqa: E402


class RecordingTelegram:
    def __init__(self):
        self.messages = []

    def send_message(self, telegram_id, text):
        self.messages.append((telegram_id, text))
        return {"ok": True, "result": {"message_id": len(self.messages)}}


@pytest.mark.django_db
def test_policy_edits_preserve_send_outcomes_and_rolled_back_readiness_replays_without_duplicate_work(
    monkeypatch,
):
    manager = get_user_model().objects.create_user(
        username="manager-110706",
        password="unused-password",
        is_staff=True,
        is_superuser=True,
    )
    first_recipient = Customer.objects.create(
        telegram_id=110706, display_name="First Recipient 110706"
    )
    second_recipient = Customer.objects.create(
        telegram_id=110707, display_name="Second Recipient 110707"
    )
    client = Client()
    client.force_login(manager)
    url = reverse("admin:outbox_notificationpolicy_change", args=[1])
    policy = NotificationPolicy.objects.get(pk=1)
    first_message = "پیام نخست ۱۱۰۷۰۶"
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
            "correlation_key": "policy-first-110706",
            "reason": "First scheduled message",
        },
        secure=True,
    )
    assert first.status_code == 302
    scheduled_at = datetime(2025, 3, 30, 5, 30, tzinfo=datetime_timezone.utc)
    old_work = OutboxWork.objects.get(
        work_type="notification",
        effect_key=f"notification:policy:2:{first_recipient.pk}",
    )
    assert old_work.next_retry_at == scheduled_at
    telegram = RecordingTelegram()
    completed = process_outbox_work(
        old_work.pk, telegram=telegram, now=scheduled_at
    )
    assert completed.status == "completed"
    assert completed.completed_at is not None
    assert completed.attempt_count == 1
    assert completed.outcome["state"] == "succeeded"
    assert telegram.messages == [
        (first_recipient.telegram_id, first_message)
    ]
    old_outcome = completed.outcome
    old_completed_at = completed.completed_at
    old_payload = completed.payload

    second_message = "پیام دوم ۱۱۰۷۰۶"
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
            "correlation_key": "policy-second-110706",
            "reason": "Edited scheduled message",
        },
        secure=True,
    )
    assert second.status_code == 302
    policy.refresh_from_db()
    assert policy.message == second_message
    assert policy.version == 3
    assert list(policy.recipients.values_list("pk", flat=True)) == [
        second_recipient.pk
    ]
    old_work.refresh_from_db()
    assert old_work.payload == old_payload
    assert old_work.outcome == old_outcome
    assert old_work.completed_at == old_completed_at
    assert old_work.attempt_count == 1
    assert old_work.status == "completed"
    new_work = OutboxWork.objects.get(
        work_type="notification",
        effect_key=f"notification:policy:3:{second_recipient.pk}",
    )
    assert new_work.payload["text"] == second_message
    assert new_work.next_retry_at == datetime(
        2025, 3, 31, 6, 30, tzinfo=datetime_timezone.utc
    )
    assert not OutboxWork.objects.filter(
        effect_key=f"notification:policy:3:{first_recipient.pk}"
    ).exists()
    repeat_telegram = RecordingTelegram()
    process_outbox_work(
        old_work.pk,
        telegram=repeat_telegram,
        now=scheduled_at,
    )
    assert repeat_telegram.messages == []
    old_work.refresh_from_db()
    assert old_work.attempt_count == 1
    assert old_work.completed_at == old_completed_at
    assert old_work.outcome == old_outcome

    order = Order.objects.create(
        customer=first_recipient,
        reference="rollback-ready-110706",
        title="Rollback readiness 110706",
        researcher_name="Researcher",
        state="accepted",
        offering="paper",
        intake_completed=True,
        version=1,
    )
    FileReference.objects.create(
        order=order,
        reference="rollback-ready-archive-110706",
        purpose="archive",
        available=True,
        version=1,
    )

    def fail_notice(**_kwargs):
        raise RuntimeError("injected readiness notice failure")

    with monkeypatch.context() as patch:
        patch.setattr("orders.services.commit_obligation", fail_notice)
        with pytest.raises(RuntimeError, match="injected readiness notice"):
            order_services.mark_order_ready(
                order.pk,
                reviewed_version=1,
                actor=manager,
                correlation_key="rollback-ready-110706",
            )
    order.refresh_from_db()
    assert order.state == "accepted"
    assert order.version == 1
    assert not ManagerAction.objects.filter(
        correlation_key="rollback-ready-110706"
    ).exists()
    assert not OutboxWork.objects.filter(
        payload__order_reference=order.reference
    ).exists()

    ready = order_services.mark_order_ready(
        order.pk,
        reviewed_version=1,
        actor=manager,
        correlation_key="rollback-ready-110706",
    )
    assert ready.state == "ready_for_final_payment"
    notice_filter = OutboxWork.objects.filter(
        work_type="notification",
        effect_key=f"notification:order_ready:{order.reference}",
    )
    assert notice_filter.count() == 1
    replay = order_services.mark_order_ready(
        order.pk,
        reviewed_version=1,
        actor=manager,
        correlation_key="rollback-ready-110706",
    )
    assert replay.state == "ready_for_final_payment"
    assert notice_filter.count() == 1
    assert ManagerAction.objects.filter(
        correlation_key="rollback-ready-110706"
    ).count() == 1
    assert OutboxWork.objects.filter(
        work_type="notification",
        payload__order_reference=order.reference,
    ).count() == 1
    assert (
        Configuration.objects.get(pk=1).optional_notifications_enabled is True
    )
