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
from catalog.models import Offering  # noqa: E402
from wallet.models import DiscountCode  # noqa: E402
from wallet.promotions import (  # noqa: E402
    DiscountCodeConflict,
    InvalidDiscountCode,
    issue_discount_code,
)


@pytest.mark.django_db
def test_multiple_selected_offerings_are_allowed_and_invalid_terms_are_rejected():
    manager = get_user_model().objects.create_user(
        username="manager-950303",
        password="unused-password",
        is_staff=True,
        is_superuser=True,
    )
    thesis = Offering.objects.get(key="thesis")
    paper = Offering.objects.get(key="paper")

    created = issue_discount_code(
        code="MULTI25",
        amount=25,
        offering_scope=[thesis, paper],
        deadline=None,
        actor=manager,
    )
    assert set(created.offering_scope.values_list("key", flat=True)) == {
        "thesis",
        "paper",
    }
    assert created.amount == 25
    assert created.deadline is None
    assert created.version == 1
    assert DiscountCode.objects.count() == 1
    assert ManagerAction.objects.count() == 1

    invalid_terms = [
        {"amount": 0},
        {"amount": -5},
        {"amount": 1.5},
        {"amount": Decimal("12.5")},
        {"amount": "100"},
        {"amount": True},
        {"offering_scope": []},
        {"offering_scope": ()},
        {"offering_scope": ["unknown"]},
        {"offering_scope": [""]},
        {"offering_scope": "thesis"},
        {"code": "   "},
        {"code": "x" * 65},
    ]
    defaults = {
        "code": "TERMS25",
        "amount": 25,
        "offering_scope": [thesis],
        "deadline": None,
        "actor": manager,
    }
    for overrides in invalid_terms:
        with pytest.raises(InvalidDiscountCode):
            issue_discount_code(**{**defaults, **overrides})

    with pytest.raises(DiscountCodeConflict):
        issue_discount_code(
            code="MULTI25",
            amount=30,
            offering_scope=[thesis],
            deadline=None,
            actor=manager,
        )
    with pytest.raises(DiscountCodeConflict):
        issue_discount_code(
            code="multi25",
            amount=25,
            offering_scope=[thesis],
            deadline=None,
            actor=manager,
        )

    created.refresh_from_db()
    assert created.amount == 25
    assert set(created.offering_scope.values_list("key", flat=True)) == {
        "thesis",
        "paper",
    }
    assert created.version == 1
    assert DiscountCode.objects.count() == 1
    assert ManagerAction.objects.count() == 1

    client = Client()
    client.force_login(manager)
    add_url = reverse("admin:wallet_discountcode_add")
    invalid_payloads = [
        {
            "code": "BADZERO",
            "amount": "0",
            "scope": "shop",
            "version": "1",
            "_save": "Save",
        },
        {
            "code": "BADFRACTION",
            "amount": "1.5",
            "scope": "shop",
            "version": "1",
            "_save": "Save",
        },
        {
            "code": "EMPTYSCOPE",
            "amount": "20",
            "scope": "selected",
            "version": "1",
            "_save": "Save",
        },
        {
            "code": "UNKNOWNSCOPE",
            "amount": "20",
            "scope": "selected",
            "offering_scope": "999999",
            "version": "1",
            "_save": "Save",
        },
        {
            "code": "MULTI25",
            "amount": "20",
            "scope": "shop",
            "version": "1",
            "_save": "Save",
        },
    ]
    for payload in invalid_payloads:
        response = client.post(add_url, payload)
        assert response.status_code == 200
    assert DiscountCode.objects.count() == 1
    assert ManagerAction.objects.count() == 1
