import os

import pytest

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "openscience.test_settings")

import django

django.setup()

from django.contrib.auth import get_user_model  # noqa: E402
from django.test import Client  # noqa: E402
from django.urls import reverse  # noqa: E402

from audit.models import ManagerAction  # noqa: E402
from catalog.models import Rate  # noqa: E402


@pytest.mark.django_db
def test_only_an_authenticated_manager_can_save_and_history_is_read_only():
    User = get_user_model()
    manager = User.objects.create_user(
        username="manager-930602",
        password="unused-password",
        is_staff=True,
        is_superuser=True,
    )
    nonstaff = User.objects.create_user(
        username="customer-930602",
        password="unused-password",
        is_staff=False,
    )
    staff_without_permission = User.objects.create_user(
        username="staff-930602",
        password="unused-password",
        is_staff=True,
    )
    rate = Rate.objects.get(offering__key="thesis", degree__key="phd")
    original = {
        "base_price": rate.base_price,
        "rush_surcharge": rate.rush_surcharge,
        "standard_days": rate.standard_days,
        "rush_days": rate.rush_days,
        "version": rate.version,
    }
    change_url = reverse("admin:catalog_rate_change", args=[rate.pk])
    payload = {
        "base_price": "3100",
        "rush_surcharge": "900",
        "standard_days": "20",
        "rush_days": "6",
        "version": str(rate.version),
        "_save": "Save",
    }
    client = Client()

    for user in (None, nonstaff, staff_without_permission):
        if user is None:
            client.logout()
        else:
            client.force_login(user)
        response = client.post(change_url, payload)
        assert response.status_code in (302, 403)
        rate.refresh_from_db()
        assert {
            "base_price": rate.base_price,
            "rush_surcharge": rate.rush_surcharge,
            "standard_days": rate.standard_days,
            "rush_days": rate.rush_days,
            "version": rate.version,
        } == original
        assert ManagerAction.objects.count() == 0

    client.force_login(manager)
    assert client.get(change_url).status_code == 200
    response = client.post(change_url, payload)
    assert response.status_code == 302
    rate.refresh_from_db()
    assert rate.base_price == 3100
    assert rate.rush_surcharge == 900
    assert rate.standard_days == 20
    assert rate.rush_days == 6
    assert rate.version == original["version"] + 1

    action = ManagerAction.objects.get()
    assert action.manager_id == manager.pk
    assert action.target_type == "rate"
    assert action.target_id == str(rate.pk)
    assert action.operation == "update_rate"
    assert action.created_at is not None
    assert action.correlation_key
    assert action.before == {
        "base_price": original["base_price"],
        "rush_surcharge": original["rush_surcharge"],
        "standard_days": original["standard_days"],
        "rush_days": original["rush_days"],
    }
    assert action.after == {
        "base_price": 3100,
        "rush_surcharge": 900,
        "standard_days": 20,
        "rush_days": 6,
    }

    history = client.get(reverse("admin:audit_manageraction_changelist"))
    assert history.status_code == 200
    html = history.content.decode()
    assert manager.username in html
    assert str(rate.pk) in html
    assert "update_rate" in html
    assert action.correlation_key in html
    assert "3100" in html
    assert "2800" in html

    change_action_url = reverse(
        "admin:audit_manageraction_change", args=[action.pk]
    )
    tampered = client.post(
        change_action_url, {"operation": "tampered", "_save": "Save"}
    )
    assert tampered.status_code == 403
    add_action_url = reverse("admin:audit_manageraction_add")
    assert client.get(add_action_url).status_code == 403
    delete_action_url = reverse(
        "admin:audit_manageraction_delete", args=[action.pk]
    )
    assert client.post(delete_action_url, {"post": "yes"}).status_code == 403
    action.refresh_from_db()
    assert action.operation == "update_rate"
    assert ManagerAction.objects.count() == 1
