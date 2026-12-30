import os

import pytest

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "openscience.test_settings")

import django

django.setup()

from django.contrib.auth import get_user_model  # noqa: E402

from audit.models import ManagerAction  # noqa: E402
from catalog.models import Rate  # noqa: E402
from catalog.services import update_rate  # noqa: E402


@pytest.mark.django_db
def test_a_failed_history_write_rolls_back_the_rate_edit(monkeypatch):
    manager = get_user_model().objects.create_user(
        username="manager-930603",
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

    def fail_save(self, *args, **kwargs):
        raise RuntimeError("history write failed")

    monkeypatch.setattr(ManagerAction, "save", fail_save)

    with pytest.raises(RuntimeError, match="history write failed"):
        update_rate(
            rate.pk,
            expected_version=rate.version,
            base_price=3100,
            rush_surcharge=900,
            standard_days=20,
            rush_days=6,
            actor=manager,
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
