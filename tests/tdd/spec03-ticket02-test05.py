import os
from decimal import Decimal

import pytest

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "openscience.test_settings")

import django

django.setup()

from django.contrib.auth import get_user_model  # noqa: E402
from django.test import Client  # noqa: E402
from django.urls import reverse  # noqa: E402

from audit.models import ManagerAction  # noqa: E402
from catalog.models import Rate  # noqa: E402
from catalog.services import InvalidRate, update_rate  # noqa: E402


@pytest.mark.django_db
def test_invalid_edits_leave_terms_version_and_history_unchanged():
    manager = get_user_model().objects.create_user(
        username="manager-930605",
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
    defaults = {
        "base_price": 3100,
        "rush_surcharge": 900,
        "standard_days": 20,
        "rush_days": 6,
        "expected_version": original["version"],
        "actor": manager,
    }
    invalid_overrides = [
        {"base_price": 3100.5},
        {"base_price": Decimal("3100.5")},
        {"base_price": 0},
        {"rush_surcharge": 0},
        {"rush_surcharge": -100},
        {"standard_days": 0},
        {"rush_days": 0},
        {"standard_days": -1},
        {"rush_days": -1},
        {"standard_days": 21, "rush_days": 21},
        {"standard_days": 21, "rush_days": 22},
        {"expected_version": 0},
        {"expected_version": 1.5},
    ]

    for overrides in invalid_overrides:
        with pytest.raises(InvalidRate):
            update_rate(rate.pk, **{**defaults, **overrides})
        rate.refresh_from_db()
        assert {
            "base_price": rate.base_price,
            "rush_surcharge": rate.rush_surcharge,
            "standard_days": rate.standard_days,
            "rush_days": rate.rush_days,
            "version": rate.version,
        } == original
        assert ManagerAction.objects.count() == 0

    client = Client()
    client.force_login(manager)
    change_url = reverse("admin:catalog_rate_change", args=[rate.pk])
    valid_payload = {
        "base_price": "3100",
        "rush_surcharge": "900",
        "standard_days": "20",
        "rush_days": "6",
        "version": str(original["version"]),
        "_save": "Save",
    }
    invalid_payloads = [
        {"base_price": "3100.5"},
        {"rush_surcharge": "0"},
        {"standard_days": "0"},
        {"rush_days": "21"},
        {"version": ""},
    ]
    for overrides in invalid_payloads:
        response = client.post(change_url, {**valid_payload, **overrides})
        assert response.status_code == 200
        rate.refresh_from_db()
        assert {
            "base_price": rate.base_price,
            "rush_surcharge": rate.rush_surcharge,
            "standard_days": rate.standard_days,
            "rush_days": rate.rush_days,
            "version": rate.version,
        } == original
        assert ManagerAction.objects.count() == 0
