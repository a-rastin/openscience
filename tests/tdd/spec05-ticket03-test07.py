import os

import pytest

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "openscience.test_settings")

import django

django.setup()

from django.contrib.auth import get_user_model  # noqa: E402

from audit.models import ManagerAction  # noqa: E402
from catalog.models import Offering  # noqa: E402
from wallet.models import DiscountCode  # noqa: E402
from wallet.promotions import (  # noqa: E402
    issue_discount_code,
    update_discount_code,
)


@pytest.mark.django_db
def test_a_failed_audit_write_rolls_back_Discount_Code_issuance_and_edits(monkeypatch):
    manager = get_user_model().objects.create_user(
        username="manager-950307",
        password="unused-password",
        is_staff=True,
        is_superuser=True,
    )
    thesis = Offering.objects.get(key="thesis")
    paper = Offering.objects.get(key="paper")

    def fail_save(self, *args, **kwargs):
        raise RuntimeError("audit write failed")

    monkeypatch.setattr(ManagerAction, "save", fail_save)

    with pytest.raises(RuntimeError, match="audit write failed"):
        issue_discount_code(
            code="ROLLBACK40",
            amount=40,
            offering_scope=[thesis],
            deadline=None,
            actor=manager,
        )
    assert DiscountCode.objects.count() == 0
    assert ManagerAction.objects.count() == 0

    monkeypatch.undo()
    discount = issue_discount_code(
        code="ROLLBACK40",
        amount=40,
        offering_scope=[thesis],
        deadline=None,
        actor=manager,
    )
    original = {
        "amount": discount.amount,
        "version": discount.version,
        "deadline": discount.deadline,
        "offering_scope": list(
            discount.offering_scope.order_by("key").values_list(
                "key", flat=True
            )
        ),
    }
    action_count = ManagerAction.objects.count()

    monkeypatch.setattr(ManagerAction, "save", fail_save)
    with pytest.raises(RuntimeError, match="audit write failed"):
        update_discount_code(
            discount.pk,
            expected_version=1,
            code="ROLLBACK40",
            amount=90,
            offering_scope=[thesis, paper],
            deadline=None,
            actor=manager,
        )

    discount.refresh_from_db()
    assert discount.amount == original["amount"]
    assert discount.version == original["version"]
    assert discount.deadline == original["deadline"]
    assert list(
        discount.offering_scope.order_by("key").values_list("key", flat=True)
    ) == original["offering_scope"]
    assert ManagerAction.objects.count() == action_count
