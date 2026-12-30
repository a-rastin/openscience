import os
from datetime import datetime, timezone

import pytest

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "openscience.test_settings")

import django

django.setup()

from django.contrib.auth import get_user_model  # noqa: E402

from audit.models import ManagerAction  # noqa: E402
from catalog.models import Offering  # noqa: E402
from wallet.promotions import (  # noqa: E402
    issue_discount_code,
    update_discount_code,
)


@pytest.mark.django_db
def test_Discount_Code_issuance_and_edits_commit_redacted_Manager_audit():
    manager = get_user_model().objects.create_user(
        username="manager-950306",
        password="unused-password",
        is_staff=True,
        is_superuser=True,
    )
    other_manager = get_user_model().objects.create_user(
        username="manager-950306-b",
        password="unused-password",
        is_staff=True,
        is_superuser=True,
    )
    thesis = Offering.objects.get(key="thesis")
    paper = Offering.objects.get(key="paper")
    deadline = datetime(2025, 3, 20, 21, 0, tzinfo=timezone.utc)

    discount = issue_discount_code(
        code="AUDIT40",
        amount=40,
        offering_scope=[thesis],
        deadline=deadline,
        actor=manager,
        correlation_key="issue-audit-950306",
    )
    updated = update_discount_code(
        discount.pk,
        expected_version=1,
        code="AUDIT40",
        amount=55,
        offering_scope=[thesis, paper],
        deadline=None,
        actor=other_manager,
        correlation_key="edit-audit-950306",
    )
    assert updated.pk == discount.pk
    assert updated.code == "AUDIT40"
    assert updated.version == 2

    actions = list(
        ManagerAction.objects.filter(correlation_key__in=[
            "issue-audit-950306",
            "edit-audit-950306",
        ]).order_by("id")
    )
    assert len(actions) == 2
    issue_action, edit_action = actions

    assert issue_action.manager_id == manager.pk
    assert issue_action.target_type == "discount_code"
    assert issue_action.target_id == str(discount.pk)
    assert issue_action.operation == "issue_discount_code"
    assert issue_action.correlation_key == "issue-audit-950306"
    assert issue_action.created_at is not None
    assert issue_action.before == {}
    assert issue_action.after == {
        "code": "AUDIT40",
        "amount": 40,
        "offering_scope": ["thesis"],
        "deadline": "2025-03-20T21:00:00Z",
        "version": 1,
    }

    assert edit_action.manager_id == other_manager.pk
    assert edit_action.target_type == "discount_code"
    assert edit_action.target_id == str(discount.pk)
    assert edit_action.operation == "update_discount_code"
    assert edit_action.correlation_key == "edit-audit-950306"
    assert edit_action.created_at is not None
    assert edit_action.before == {
        "code": "AUDIT40",
        "amount": 40,
        "offering_scope": ["thesis"],
        "deadline": "2025-03-20T21:00:00Z",
        "version": 1,
    }
    assert edit_action.after == {
        "code": "AUDIT40",
        "amount": 55,
        "offering_scope": ["paper", "thesis"],
        "deadline": None,
        "version": 2,
    }
