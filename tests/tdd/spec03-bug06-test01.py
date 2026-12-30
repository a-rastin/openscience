import os

import pytest

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "openscience.test_settings")

import django

django.setup()

from catalog.models import Degree, Offering  # noqa: E402


@pytest.mark.django_db
def test_manager_dashboard_labels_degree_and_offering_by_title():
    degree = Degree.objects.get(key="masters")
    offering = Offering.objects.get(key="thesis_proposal")

    assert str(degree) == degree.title
    assert str(offering) == offering.title
    assert str(degree) != f"Degree object ({degree.pk})"
    assert str(offering) != f"Offering object ({offering.pk})"
