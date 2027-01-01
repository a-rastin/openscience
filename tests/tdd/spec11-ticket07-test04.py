import os
from datetime import datetime, timezone as datetime_timezone

import pytest

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "openscience.test_settings")

import django

django.setup()

from django.contrib.auth import get_user_model  # noqa: E402
from django.db import DatabaseError  # noqa: E402
from django.test import Client  # noqa: E402
from django.urls import reverse  # noqa: E402

from access.models import Configuration, Customer  # noqa: E402
from audit.models import ManagerAction  # noqa: E402
from outbox.models import NotificationPolicy, OutboxWork  # noqa: E402


@pytest.mark.django_db
def test_policy_rejects_invalid_inputs_and_stale_changes_and_commits_redacted_audit_with_retry(
    monkeypatch,
):
    manager = get_user_model().objects.create_user(
        username="manager-110705",
        password="unused-password",
        is_staff=True,
        is_superuser=True,
    )
    recipient = Customer.objects.create(
        telegram_id=110705, display_name="Audit Recipient 110705"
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
    base_payload = {
        "message": "پیام معتبر ۱۱۰۷۰۵",
        "recipients": [str(recipient.pk)],
        "scheduled_at": "1404/01/10 09:00",
        "optional_notifications_enabled": "on",
        "readiness_enabled": "on",
        "readiness_recipient": "customer",
        "version": str(policy.version),
        "reason": "Policy validation",
    }
    invalid_payloads = [
        {
            **base_payload,
            "message": "   ",
            "correlation_key": "invalid-empty-message-110705",
        },
        {
            **base_payload,
            "scheduled_at": "not-a-schedule",
            "correlation_key": "invalid-schedule-text-110705",
        },
        {
            **base_payload,
            "scheduled_at": "1404/13/01 09:00",
            "correlation_key": "invalid-schedule-month-110705",
        },
        {
            **base_payload,
            "scheduled_at": "1404/01/32 09:00",
            "correlation_key": "invalid-schedule-day-110705",
        },
    ]
    for payload in invalid_payloads:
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

    NotificationPolicy.objects.filter(pk=1).update(
        message="Concurrent message 110705", version=original["version"] + 1
    )
    stale = client.post(
        url,
        {
            **base_payload,
            "message": "Stale message 110705",
            "correlation_key": "stale-policy-110705",
        },
        secure=True,
    )
    assert stale.status_code == 409
    stale_html = stale.content.decode()
    assert f"Latest version is {original['version'] + 1}" in stale_html
    assert "Concurrent message 110705" in stale_html
    policy.refresh_from_db()
    assert policy.message == "Concurrent message 110705"
    assert policy.version == original["version"] + 1
    assert not ManagerAction.objects.filter(
        correlation_key="stale-policy-110705"
    ).exists()
    NotificationPolicy.objects.filter(pk=1).update(
        message=original["message"], version=original["version"]
    )
    Configuration.objects.filter(pk=1).update(
        optional_notifications_enabled=True
    )

    failed_payload = {
        **base_payload,
        "message": "پیام محرمانه ۱۱۰۷۰۵",
        "correlation_key": "audit-policy-110705",
        "reason": "Policy audit update",
    }

    def fail_save(self, *args, **kwargs):
        raise DatabaseError("injected policy audit failure")

    monkeypatch.setattr(ManagerAction, "save", fail_save)
    failed = client.post(url, failed_payload, secure=True)
    assert failed.status_code == 503
    policy.refresh_from_db()
    assert policy.message == original["message"]
    assert policy.version == original["version"]
    assert not OutboxWork.objects.filter(
        effect_key__startswith="notification:policy:"
    ).exists()
    assert not ManagerAction.objects.filter(
        correlation_key="audit-policy-110705"
    ).exists()
    monkeypatch.undo()

    committed = client.post(url, failed_payload, secure=True)
    assert committed.status_code == 302
    policy.refresh_from_db()
    assert policy.message == failed_payload["message"]
    assert policy.scheduled_at == datetime(
        2025, 3, 30, 5, 30, tzinfo=datetime_timezone.utc
    )
    assert policy.version == original["version"] + 1
    action = ManagerAction.objects.get(correlation_key="audit-policy-110705")
    assert action.manager_id == manager.pk
    assert action.target_type == "notification_policy"
    assert action.target_id == "1"
    assert action.operation == "update_notification_policy"
    assert action.reason == "Policy audit update"
    assert action.before["version"] == original["version"]
    assert action.after["version"] == original["version"] + 1
    assert action.before["message"] == "[REDACTED]"
    assert action.after["message"] == "[REDACTED]"
    assert action.after["recipient_customer_ids"] == [recipient.pk]

    repeated = client.post(url, failed_payload, secure=True)
    assert repeated.status_code == 302
    policy.refresh_from_db()
    assert policy.version == original["version"] + 1
    assert ManagerAction.objects.filter(
        correlation_key="audit-policy-110705"
    ).count() == 1
    assert OutboxWork.objects.filter(
        effect_key__startswith="notification:policy:"
    ).count() == 1
    conflict = client.post(
        url,
        {**failed_payload, "message": "پیام متفاوت ۱۱۰۷۰۵"},
        secure=True,
    )
    assert conflict.status_code == 409
    policy.refresh_from_db()
    assert policy.message == failed_payload["message"]
    assert policy.version == original["version"] + 1
