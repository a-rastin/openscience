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
def test_two_managers_editing_same_customer_version_keep_winner_and_allow_reviewed_resubmission():
    User = get_user_model()
    manager_a = User.objects.create_user(
        username="manager-110301-a",
        password="unused-password",
        is_staff=True,
        is_superuser=True,
    )
    manager_b = User.objects.create_user(
        username="manager-110301-b",
        password="unused-password",
        is_staff=True,
        is_superuser=True,
    )
    customer = Customer.objects.create(
        telegram_id=110301,
        display_name="Original Customer 110301",
    )
    client_a = Client()
    client_a.force_login(manager_a)
    client_b = Client()
    client_b.force_login(manager_b)
    url = reverse("admin:access_customer_edit_profile", args=[customer.pk])

    page = client_a.get(url, secure=True)
    assert page.status_code == 200
    assert b'name="display_name"' in page.content
    assert b'name="expected_version"' in page.content

    winning_fields = {
        "display_name": "Winning Name 110301",
        "expected_version": "1",
        "correlation_key": "customer-profile-win-110301",
        "reason": "Profile correction",
    }
    saved = client_a.post(url, winning_fields, secure=True)
    assert saved.status_code == 302
    customer.refresh_from_db()
    assert customer.display_name == "Winning Name 110301"
    assert customer.version == 2
    winner_action = ManagerAction.objects.get(
        correlation_key="customer-profile-win-110301"
    )
    assert winner_action.manager_id == manager_a.pk
    assert winner_action.target_type == "customer"
    assert winner_action.target_id == str(customer.pk)
    assert winner_action.operation == "update_customer_profile"
    assert winner_action.reason == "Profile correction"
    assert winner_action.before["display_name"] == "[REDACTED]"
    assert winner_action.after["display_name"] == "[REDACTED]"
    serialized = json.dumps(
        {"before": winner_action.before, "after": winner_action.after},
        ensure_ascii=False,
    )
    assert "Original Customer 110301" not in serialized
    assert "Winning Name 110301" not in serialized

    replayed = client_a.post(url, winning_fields, secure=True)
    assert replayed.status_code == 302
    customer.refresh_from_db()
    assert customer.display_name == "Winning Name 110301"
    assert customer.version == 2
    assert ManagerAction.objects.filter(
        correlation_key="customer-profile-win-110301"
    ).count() == 1

    stale_fields = {
        "display_name": "Stale Name 110301",
        "expected_version": "1",
        "correlation_key": "customer-profile-stale-110301",
        "reason": "Stale edit",
    }
    stale = client_b.post(url, stale_fields, secure=True)
    assert stale.status_code == 409
    stale_html = stale.content.decode()
    assert "Winning Name 110301" in stale_html
    assert "Latest version is 2" in stale_html
    assert 'value="2"' in stale_html
    customer.refresh_from_db()
    assert customer.display_name == "Winning Name 110301"
    assert customer.version == 2
    assert not ManagerAction.objects.filter(
        correlation_key="customer-profile-stale-110301"
    ).exists()

    reviewed_fields = {
        "display_name": "Reviewed Name 110301",
        "expected_version": "2",
        "correlation_key": "customer-profile-reviewed-110301",
        "reason": "Reviewed resubmission",
    }
    reviewed = client_b.post(url, reviewed_fields, secure=True)
    assert reviewed.status_code == 302
    customer.refresh_from_db()
    assert customer.display_name == "Reviewed Name 110301"
    assert customer.version == 3
    reviewed_action = ManagerAction.objects.get(
        correlation_key="customer-profile-reviewed-110301"
    )
    assert reviewed_action.manager_id == manager_b.pk
    assert reviewed_action.before["version"] == 2
    assert reviewed_action.after["version"] == 3
