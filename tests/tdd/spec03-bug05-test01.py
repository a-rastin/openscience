import os

import pytest

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "openscience.test_settings")

import django

django.setup()

from django.contrib.auth import get_user_model  # noqa: E402
from django.db import IntegrityError, transaction  # noqa: E402

from audit.models import ManagerAction  # noqa: E402
from catalog.models import Rate  # noqa: E402
from catalog.services import InvalidRate, update_rate  # noqa: E402


@pytest.mark.django_db
def test_rate_validation_rejects_rush_total_above_telegram_stars_limit():
    manager = get_user_model().objects.create_user(
        username="manager-93060501",
        password="unused-password",
        is_staff=True,
        is_superuser=True,
    )
    rate = Rate.objects.get(offering__key="thesis_proposal", degree__key="masters")
    original = {
        "base_price": rate.base_price,
        "rush_surcharge": rate.rush_surcharge,
        "standard_days": rate.standard_days,
        "rush_days": rate.rush_days,
        "version": rate.version,
    }
    defaults = {
        "expected_version": original["version"],
        "standard_days": 7,
        "rush_days": 3,
        "actor": manager,
    }

    for base_price, rush_surcharge in [
        (2_147_483_647, 150),
        (9_900, 150),
    ]:
        with pytest.raises(InvalidRate):
            update_rate(
                rate.pk,
                base_price=base_price,
                rush_surcharge=rush_surcharge,
                **defaults,
            )
        rate.refresh_from_db()
        assert {
            "base_price": rate.base_price,
            "rush_surcharge": rate.rush_surcharge,
            "standard_days": rate.standard_days,
            "rush_days": rate.rush_days,
            "version": rate.version,
        } == original
        assert ManagerAction.objects.count() == 0

    updated = update_rate(
        rate.pk,
        base_price=9_850,
        rush_surcharge=150,
        **defaults,
    )
    assert updated.base_price == 9_850
    assert updated.rush_surcharge == 150
    assert ManagerAction.objects.count() == 1


@pytest.mark.django_db
def test_database_rejects_rate_whose_rush_total_exceeds_stars_limit():
    rate = Rate.objects.get(offering__key="thesis_proposal", degree__key="masters")

    with pytest.raises(IntegrityError):
        with transaction.atomic():
            Rate.objects.filter(pk=rate.pk).update(
                base_price=9_900,
                rush_surcharge=150,
            )

    rate.refresh_from_db()
    assert (rate.base_price, rate.rush_surcharge) == (700, 150)
