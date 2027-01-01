import os

import pytest

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "openscience.test_settings")

import django

django.setup()

from django.contrib.auth import get_user_model  # noqa: E402
from django.test import Client  # noqa: E402
from django.urls import reverse  # noqa: E402

from audit.models import ManagerAction  # noqa: E402
from outbox.models import NotificationPolicy  # noqa: E402


@pytest.mark.django_db
def test_forged_attempts_to_disable_readiness_or_remove_customer_recipient_are_rejected():
    manager = get_user_model().objects.create_user(
        username="manager-110701",
        password="unused-password",
        is_staff=True,
        is_superuser=True,
    )
    client = Client()
    client.force_login(manager)
    policy = NotificationPolicy.objects.get(pk=1)
    original = {
        "message": policy.message,
        "scheduled_at": policy.scheduled_at,
        "readiness_enabled": policy.readiness_enabled,
        "readiness_recipient": policy.readiness_recipient,
        "version": policy.version,
    }
    url = reverse("admin:outbox_notificationpolicy_change", args=[1])
    page = client.get(url, secure=True)
    assert page.status_code == 200
    html = page.content.decode()
    for field in (
        "message",
        "recipients",
        "scheduled_at",
        "optional_notifications_enabled",
        "readiness_enabled",
        "readiness_recipient",
        "version",
        "correlation_key",
        "reason",
    ):
        assert f'name="{field}"' in html

    base_payload = {
        "message": "پیام آزمایشی 110701",
        "scheduled_at": "1404/01/10 09:00",
        "optional_notifications_enabled": "on",
        "readiness_enabled": "on",
        "readiness_recipient": "customer",
        "version": str(policy.version),
        "reason": "Forged readiness change",
    }
    forged_payloads = [
        {
            **base_payload,
            "readiness_enabled": "",
            "correlation_key": "forged-readiness-off-110701",
        },
        {
            **base_payload,
            "readiness_enabled": "",
            "readiness_recipient": "",
            "correlation_key": "forged-readiness-removed-110701",
        },
        {
            **base_payload,
            "readiness_recipient": "",
            "correlation_key": "forged-recipient-empty-110701",
        },
        {
            **base_payload,
            "readiness_recipient": "manager",
            "correlation_key": "forged-recipient-manager-110701",
        },
    ]
    for payload in forged_payloads:
        rejected = client.post(url, payload, secure=True)
        assert rejected.status_code == 400
        policy.refresh_from_db()
        assert {
            "message": policy.message,
            "scheduled_at": policy.scheduled_at,
            "readiness_enabled": policy.readiness_enabled,
            "readiness_recipient": policy.readiness_recipient,
            "version": policy.version,
        } == original
        assert not ManagerAction.objects.filter(
            correlation_key=payload["correlation_key"]
        ).exists()
