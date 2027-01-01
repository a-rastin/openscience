import os
from datetime import datetime, timezone as datetime_timezone

import pytest

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "openscience.test_settings")

import django

django.setup()

from django.contrib.auth import get_user_model  # noqa: E402
from django.test import Client  # noqa: E402
from django.urls import reverse  # noqa: E402

from access.models import Configuration, Customer  # noqa: E402
from audit.models import ManagerAction  # noqa: E402
from orders.models import FileReference, Order  # noqa: E402
from orders.services import edit_order_title, mark_order_ready  # noqa: E402
from outbox.models import NotificationPolicy, OutboxWork  # noqa: E402
from outbox.worker import process_outbox_work  # noqa: E402


class RecordingTelegram:
    def __init__(self, *, fail=False):
        self.fail = fail
        self.messages = []

    def send_message(self, telegram_id, text):
        if self.fail:
            raise RuntimeError("unexpected send")
        self.messages.append((telegram_id, text))
        return {"ok": True, "result": {"message_id": len(self.messages)}}


@pytest.mark.django_db
def test_disabling_optional_notifications_suppresses_optional_events_while_readiness_notice_remains_for_owner():
    manager = get_user_model().objects.create_user(
        username="manager-110704",
        password="unused-password",
        is_staff=True,
        is_superuser=True,
    )
    customer = Customer.objects.create(
        telegram_id=110704, display_name="Optional Customer 110704"
    )
    client = Client()
    client.force_login(manager)
    policy = NotificationPolicy.objects.get(pk=1)
    url = reverse("admin:outbox_notificationpolicy_change", args=[1])
    disabled = client.post(
        url,
        {
            "message": "پیام اختیاری ۱۱۰۷۰۴",
            "recipients": [str(customer.pk)],
            "scheduled_at": "1404/01/10 09:00",
            "optional_notifications_enabled": "",
            "readiness_enabled": "on",
            "readiness_recipient": "customer",
            "version": str(policy.version),
            "correlation_key": "disable-optional-110704",
            "reason": "Disable optional notifications",
        },
        secure=True,
    )
    assert disabled.status_code == 302
    assert (
        Configuration.objects.get(pk=1).optional_notifications_enabled is False
    )
    assert not OutboxWork.objects.filter(
        work_type="notification",
        effect_key__startswith="notification:policy:",
    ).exists()

    edit_order = Order.objects.create(
        customer=customer,
        reference="optional-edit-order-110704",
        title="Optional edit order 110704",
        researcher_name="Researcher",
        state="awaiting_review",
        offering="thesis_proposal",
        intake_completed=True,
        version=1,
    )
    edited = edit_order_title(
        customer,
        edit_order.reference,
        version=1,
        title="Edited optional order 110704",
        retry_key="optional-title-110704",
    )
    assert edited["pending_work_ids"] == []
    assert not OutboxWork.objects.filter(
        work_type="notification",
        payload__order_reference=edit_order.reference,
    ).exists()

    order = Order.objects.create(
        customer=customer,
        reference="optional-order-110704",
        title="Optional order 110704",
        researcher_name="Researcher",
        state="accepted",
        offering="thesis_proposal",
        intake_completed=True,
        version=1,
    )
    FileReference.objects.create(
        order=order,
        reference="optional-archive-110704",
        purpose="archive",
        available=True,
        version=1,
    )
    optional_work = OutboxWork.objects.create(
        work_type="notification",
        effect_key="notification:optional-existing-110704",
        target_version=1,
        payload={
            "customer_id": customer.pk,
            "telegram_id": customer.telegram_id,
            "text": "پیام اختیاری پیشین ۱۱۰۷۰۴",
            "optional": True,
        },
    )
    telegram = RecordingTelegram()
    skipped = process_outbox_work(
        optional_work.pk,
        telegram=telegram,
        now=datetime(2027, 1, 1, 12, 0, tzinfo=datetime_timezone.utc),
    )
    assert skipped.status == "skipped"
    assert skipped.completed_at is not None
    assert telegram.messages == []

    ready = mark_order_ready(
        order.pk,
        reviewed_version=1,
        actor=manager,
        correlation_key="ready-disabled-optional-110704",
    )
    assert ready.state == "ready_for_final_payment"
    notices = OutboxWork.objects.filter(
        work_type="notification",
        payload__order_reference=order.reference,
        effect_key__startswith="notification:order_ready:",
    )
    assert notices.count() == 1
    notice = notices.get()
    assert notice.payload["telegram_id"] == customer.telegram_id
    assert "optional" not in notice.payload
    assert "آماده" in notice.payload["text"]
    assert ManagerAction.objects.filter(
        correlation_key="ready-disabled-optional-110704"
    ).exists()
