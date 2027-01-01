import json
import os

import pytest

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "openscience.test_settings")

import django

django.setup()

from django.contrib.auth import get_user_model  # noqa: E402
from django.test import Client  # noqa: E402
from django.urls import reverse  # noqa: E402

from access.models import Customer  # noqa: E402
from audit.models import ManagerAction  # noqa: E402


@pytest.mark.django_db
def test_valid_display_name_reloads_redacted_audit_and_overlong_input_rejects_without_change():
    manager = get_user_model().objects.create_user(
        username="manager-110302",
        password="unused-password",
        is_staff=True,
        is_superuser=True,
    )
    customer = Customer.objects.create(
        telegram_id=110302,
        display_name="Original Profile 110302",
    )
    client = Client()
    client.force_login(manager)
    change_url = reverse("admin:access_customer_change", args=[customer.pk])
    profile_url = reverse(
        "admin:access_customer_edit_profile", args=[customer.pk]
    )

    record = client.get(change_url, secure=True)
    assert record.status_code == 200
    assert profile_url in record.content.decode()

    saved = client.post(
        profile_url,
        {
            "display_name": "Valid Saved Name 110302",
            "expected_version": "1",
            "correlation_key": "customer-profile-valid-110302",
            "reason": "Profile review",
        },
        secure=True,
    )
    assert saved.status_code == 302
    reloaded = client.get(change_url, secure=True)
    assert reloaded.status_code == 200
    reloaded_html = reloaded.content.decode()
    assert "Valid Saved Name 110302" in reloaded_html
    assert "Original Profile 110302" not in reloaded_html

    action = ManagerAction.objects.get(
        correlation_key="customer-profile-valid-110302"
    )
    assert action.target_type == "customer"
    assert action.target_id == str(customer.pk)
    assert action.operation == "update_customer_profile"
    assert action.before["display_name"] == "[REDACTED]"
    assert action.after["display_name"] == "[REDACTED]"
    serialized = json.dumps(
        {
            "before": action.before,
            "after": action.after,
            "reason": action.reason,
        },
        ensure_ascii=False,
    )
    assert "Original Profile 110302" not in serialized
    assert "Valid Saved Name 110302" not in serialized

    overlong = client.post(
        profile_url,
        {
            "display_name": "X" * 256,
            "expected_version": "2",
            "correlation_key": "customer-profile-overlong-110302",
            "reason": "Overlong attempt",
        },
        secure=True,
    )
    assert overlong.status_code == 400
    customer.refresh_from_db()
    assert customer.display_name == "Valid Saved Name 110302"
    assert customer.version == 2
    assert not ManagerAction.objects.filter(
        correlation_key="customer-profile-overlong-110302"
    ).exists()
