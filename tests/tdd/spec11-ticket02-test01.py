import os

import pytest

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "openscience.test_settings")

import django

django.setup()

from django.contrib.auth import get_user_model  # noqa: E402
from django.db import DatabaseError  # noqa: E402
from django.test import Client  # noqa: E402
from django.urls import reverse  # noqa: E402

from audit.models import ManagerAction  # noqa: E402
from catalog.models import Rate  # noqa: E402


@pytest.mark.django_db
def test_failed_audit_write_rolls_back_rate_edit_and_identical_retry_commits_both(
    monkeypatch,
):
    manager = get_user_model().objects.create_user(
        username="manager-110201",
        password="unused-password",
        is_staff=True,
        is_superuser=True,
    )
    rate = Rate.objects.get(offering__key="thesis", degree__key="phd")
    original = {
        "base_price": rate.base_price,
        "rush_surcharge": rate.rush_surcharge,
        "standard_days": rate.standard_days,
        "rush_days": rate.rush_days,
        "version": rate.version,
    }
    payload = {
        "base_price": "3200",
        "rush_surcharge": "950",
        "standard_days": "22",
        "rush_days": "8",
        "version": str(original["version"]),
        "correlation_key": "rate-audit-fail-110201",
        "reason": "Pricing review",
        "_save": "Save",
    }
    client = Client(raise_request_exception=False)
    client.force_login(manager)
    url = reverse("admin:catalog_rate_change", args=[rate.pk])

    def fail_save(self, *args, **kwargs):
        raise DatabaseError("injected audit failure")

    monkeypatch.setattr(ManagerAction, "save", fail_save)
    failed = client.post(url, payload, secure=True)
    assert failed.status_code == 503
    rate.refresh_from_db()
    assert {
        "base_price": rate.base_price,
        "rush_surcharge": rate.rush_surcharge,
        "standard_days": rate.standard_days,
        "rush_days": rate.rush_days,
        "version": rate.version,
    } == original
    assert not ManagerAction.objects.filter(
        correlation_key="rate-audit-fail-110201"
    ).exists()

    monkeypatch.undo()
    retried = client.post(url, payload, secure=True)
    assert retried.status_code == 302
    rate.refresh_from_db()
    assert rate.base_price == 3200
    assert rate.rush_surcharge == 950
    assert rate.standard_days == 22
    assert rate.rush_days == 8
    assert rate.version == original["version"] + 1
    action = ManagerAction.objects.get(
        correlation_key="rate-audit-fail-110201"
    )
    assert action.manager_id == manager.pk
    assert action.target_type == "rate"
    assert action.target_id == str(rate.pk)
    assert action.operation == "update_rate"
    assert action.reason == "Pricing review"
    assert action.created_at is not None
    assert action.before == {
        "base_price": original["base_price"],
        "rush_surcharge": original["rush_surcharge"],
        "standard_days": original["standard_days"],
        "rush_days": original["rush_days"],
    }
    assert action.after == {
        "base_price": 3200,
        "rush_surcharge": 950,
        "standard_days": 22,
        "rush_days": 8,
    }
