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
def test_rate_validation_requires_minimum_base_price_of_two_stars():
    manager = get_user_model().objects.create_user(
        username="manager-930602",
        password="unused-password",
        is_staff=True,
        is_superuser=True,
    )
    rate = Rate.objects.get(offering__key="thesis_proposal", degree__key="masters")
    original_base_price = rate.base_price

    with pytest.raises(InvalidRate):
        update_rate(
            rate.pk,
            expected_version=rate.version,
            base_price=1,
            rush_surcharge=150,
            standard_days=7,
            rush_days=3,
            actor=manager,
        )

    rate.refresh_from_db()
    assert rate.base_price == original_base_price
    assert ManagerAction.objects.count() == 0


@pytest.mark.django_db
def test_database_rejects_base_price_below_two_stars():
    rate = Rate.objects.get(offering__key="thesis_proposal", degree__key="masters")

    with pytest.raises(IntegrityError):
        with transaction.atomic():
            Rate.objects.filter(pk=rate.pk).update(base_price=1)

    rate.refresh_from_db()
    assert rate.base_price == 700
