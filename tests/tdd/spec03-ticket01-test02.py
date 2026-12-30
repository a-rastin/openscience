import os

import pytest

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "openscience.test_settings")

import django

django.setup()

from django.db import IntegrityError, transaction  # noqa: E402

from catalog.models import Rate  # noqa: E402

EXPECTED_RATES = {
    ("thesis_proposal", "clinical_subspecialty"): (1000, 150, 7, 3),
    ("thesis_proposal", "clinical_specialty"): (900, 150, 7, 3),
    ("thesis_proposal", "professional_doctorate"): (800, 150, 7, 3),
    ("thesis_proposal", "phd"): (800, 150, 7, 3),
    ("thesis_proposal", "masters"): (700, 150, 7, 3),
    ("research_proposal", None): (800, 150, 7, 3),
    ("proposal_editing", None): (800, 150, 7, 3),
    ("thesis", "clinical_subspecialty"): (3250, 800, 21, 7),
    ("thesis", "clinical_specialty"): (3000, 800, 21, 7),
    ("thesis", "professional_doctorate"): (2800, 800, 21, 7),
    ("thesis", "phd"): (2800, 800, 21, 7),
    ("thesis", "masters"): (2500, 800, 21, 7),
    ("thesis_editing", None): (800, 150, 7, 3),
    ("paper", None): (800, 150, 7, 3),
}


@pytest.mark.django_db
def test_initial_catalog_contains_all_fourteen_rates_from_the_design():
    rows = list(
        Rate.objects.select_related("offering", "degree").values_list(
            "offering__key",
            "degree__key",
            "base_price",
            "rush_surcharge",
            "standard_days",
            "rush_days",
        )
    )
    assert len(rows) == 14
    actual = {
        (offering, degree): (base, surcharge, standard, rush)
        for offering, degree, base, surcharge, standard, rush in rows
    }
    assert actual == EXPECTED_RATES


@pytest.mark.django_db
def test_duplicate_current_rates_are_rejected_including_offerings_without_a_degree():
    proposal_rate = Rate.objects.get(
        offering__key="thesis_proposal", degree__key="masters"
    )
    with pytest.raises(IntegrityError):
        with transaction.atomic():
            Rate.objects.create(
                offering=proposal_rate.offering,
                degree=proposal_rate.degree,
                base_price=700,
                rush_surcharge=150,
                standard_days=7,
                rush_days=3,
            )

    editing_rate = Rate.objects.get(
        offering__key="proposal_editing", degree__isnull=True
    )
    with pytest.raises(IntegrityError):
        with transaction.atomic():
            Rate.objects.create(
                offering=editing_rate.offering,
                degree=None,
                base_price=800,
                rush_surcharge=150,
                standard_days=7,
                rush_days=3,
            )

    assert Rate.objects.count() == 14


@pytest.mark.django_db
def test_equal_base_prices_for_distinct_degrees_remain_independently_editable():
    professional = Rate.objects.get(
        offering__key="thesis_proposal", degree__key="professional_doctorate"
    )
    phd = Rate.objects.get(
        offering__key="thesis_proposal", degree__key="phd"
    )
    assert professional.base_price == 800
    assert phd.base_price == 800

    professional.base_price = 810
    professional.save(update_fields=["base_price"])

    professional.refresh_from_db()
    phd.refresh_from_db()
    assert professional.base_price == 810
    assert phd.base_price == 800
    assert Rate.objects.count() == 14
