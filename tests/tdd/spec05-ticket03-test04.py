import os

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
from wallet.promotions import issue_discount_code  # noqa: E402


@pytest.mark.django_db
def test_unauthorized_users_cannot_create_or_edit_Discount_Codes():
    User = get_user_model()
    manager = User.objects.create_user(
        username="manager-950304",
        password="unused-password",
        is_staff=True,
        is_superuser=True,
    )
    nonstaff = User.objects.create_user(
        username="customer-950304",
        password="unused-password",
        is_staff=False,
    )
    staff_without_permission = User.objects.create_user(
        username="staff-950304",
        password="unused-password",
        is_staff=True,
    )
    thesis = Offering.objects.get(key="thesis")
    discount = issue_discount_code(
        code="LOCKED50",
        amount=50,
        offering_scope=[thesis],
        deadline=None,
        actor=manager,
    )
    original_action_count = ManagerAction.objects.count()

    add_url = reverse("admin:wallet_discountcode_add")
    change_url = reverse("admin:wallet_discountcode_change", args=[discount.pk])
    add_payload = {
        "code": "UNAUTH20",
        "amount": "20",
        "scope": "shop",
        "version": "1",
        "_save": "Save",
    }
    edit_payload = {
        "code": "LOCKED50",
        "amount": "90",
        "scope": "selected",
        "offering_scope": str(thesis.pk),
        "deadline": "",
        "version": "1",
        "_save": "Save",
    }
    client = Client()
    for user in (None, nonstaff, staff_without_permission):
        if user is None:
            client.logout()
        else:
            client.force_login(user)
        add_response = client.post(add_url, add_payload)
        assert add_response.status_code in (302, 403)
        edit_response = client.post(change_url, edit_payload)
        assert edit_response.status_code in (302, 403)

    assert DiscountCode.objects.count() == 1
    discount.refresh_from_db()
    assert discount.code == "LOCKED50"
    assert discount.amount == 50
    assert discount.version == 1
    assert set(discount.offering_scope.values_list("key", flat=True)) == {
        "thesis"
    }
    assert ManagerAction.objects.count() == original_action_count
