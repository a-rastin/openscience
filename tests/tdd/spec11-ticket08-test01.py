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
from audit.models import ManagerAction  # noqa: E402
from outbox.models import OutboxWork  # noqa: E402


@pytest.mark.django_db
def test_retry_request_for_an_already_completed_notice_is_rejected():
    manager = get_user_model().objects.create_user(
        username="manager-110801",
        password="unused-password",
        is_staff=True,
        is_superuser=True,
    )
    customer = Customer.objects.create(
        telegram_id=110801,
        display_name="Completed Notice Customer 110801",
    )
    completed_at = datetime(2027, 1, 1, 10, 0, tzinfo=datetime_timezone.utc)
    outcome = {
        "state": "succeeded",
        "action": "send_message",
        "response": {"ok": True, "result": {"message_id": 1}},
    }
    work = OutboxWork.objects.create(
        work_type="notification",
        status="completed",
        effect_key="notification:policy:1:110801",
        target_version=1,
        payload={
            "customer_id": customer.pk,
            "telegram_id": customer.telegram_id,
            "text": "PRIVATE-NOTICE-110801",
            "optional": True,
        },
        attempt_count=1,
        next_retry_at=completed_at,
        completed_at=completed_at,
        outcome=outcome,
    )
    client = Client()
    client.force_login(manager)
    url = reverse(
        "admin:outbox_outboxwork_retry_notification", args=[work.pk]
    )
    page = client.get(url, secure=True)
    assert page.status_code == 200
    assert "PRIVATE-NOTICE-110801" not in page.content.decode()

    rejected = client.post(
        url,
        {
            "correlation_key": "retry-completed-110801",
            "reason": "Attempt to retry a completed notice",
        },
        secure=True,
    )
    assert rejected.status_code == 409
    work.refresh_from_db()
    assert work.status == "completed"
    assert work.completed_at == completed_at
    assert work.attempt_count == 1
    assert work.outcome == outcome
    assert not ManagerAction.objects.filter(
        correlation_key="retry-completed-110801"
    ).exists()
