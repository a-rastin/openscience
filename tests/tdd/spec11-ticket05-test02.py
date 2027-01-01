import os
from datetime import datetime, timezone as datetime_timezone

import pytest

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "openscience.test_settings")

import django

django.setup()

from django.contrib.auth import get_user_model  # noqa: E402
from django.test import Client  # noqa: E402
from django.urls import reverse  # noqa: E402

from access.models import Customer  # noqa: E402
from audit.models import ManagerAction  # noqa: E402
from catalog.models import Offering  # noqa: E402
from wallet.models import (  # noqa: E402
    DiscountCode,
    DiscountCodeRedemption,
    WalletGrant,
    WalletLedgerEntry,
)
from wallet.redemption import redeem_discount_code  # noqa: E402

DEADLINE = "1404/01/10 09:00"


@pytest.mark.django_db
def test_dashboard_issues_and_edits_restricted_discount_code_and_wallet_redemption_preserves_grant_scope(
    monkeypatch,
):
    monkeypatch.setattr(
        "wallet.redemptions.clock.now",
        lambda: datetime(2025, 3, 30, 4, 5, tzinfo=datetime_timezone.utc),
    )
    manager = get_user_model().objects.create_user(
        username="manager-110502",
        password="unused-password",
        is_staff=True,
        is_superuser=True,
    )
    client = Client()
    client.force_login(manager)
    thesis = Offering.objects.get(key="thesis")
    paper = Offering.objects.get(key="paper")

    add_url = reverse("admin:wallet_discountcode_add")
    add_page = client.get(add_url, secure=True)
    assert add_page.status_code == 200
    assert b'name="correlation_key"' in add_page.content
    assert b'name="reason"' in add_page.content
    created = client.post(
        add_url,
        {
            "code": "PROMO110502",
            "amount": "80",
            "scope": "selected",
            "offering_scope": [str(thesis.pk)],
            "deadline": DEADLINE,
            "version": "1",
            "correlation_key": "discount-issue-110502",
            "reason": "Launch promotion",
            "_save": "Save",
        },
        secure=True,
    )
    assert created.status_code == 302
    discount = DiscountCode.objects.get(code="PROMO110502")
    assert discount.amount == 80
    assert discount.version == 1
    assert discount.deadline == datetime(
        2025, 3, 30, 5, 30, tzinfo=datetime_timezone.utc
    )
    assert list(
        discount.offering_scope.values_list("key", flat=True)
    ) == ["thesis"]
    issue_action = ManagerAction.objects.get(
        correlation_key="discount-issue-110502"
    )
    assert issue_action.manager_id == manager.pk
    assert issue_action.target_type == "discount_code"
    assert issue_action.target_id == str(discount.pk)
    assert issue_action.operation == "issue_discount_code"
    assert issue_action.reason == "Launch promotion"

    first = Customer.objects.create(
        telegram_id=110502, display_name="Promo Customer 110502"
    )
    second = Customer.objects.create(
        telegram_id=110503, display_name="Promo Other 110503"
    )
    confirmed = redeem_discount_code(
        first, "PROMO110502", idempotency_key="promo-110502-first"
    )
    assert confirmed.status == "confirmed"
    assert confirmed.credit == 80
    grant = WalletGrant.objects.get(customer=first)
    redemption = DiscountCodeRedemption.objects.get(discount_code=discount)
    assert grant.amount == 80
    assert grant.offering_scope == ["thesis"]
    assert redemption.offering_scope == ["thesis"]
    assert list(
        WalletLedgerEntry.objects.filter(grant=grant).values_list(
            "amount", flat=True
        )
    ) == [80]

    duplicate = redeem_discount_code(
        second, "PROMO110502", idempotency_key="promo-110503-duplicate"
    )
    assert duplicate.status == "rejected"
    assert duplicate.credit == 0
    assert not WalletGrant.objects.filter(customer=second).exists()

    change_url = reverse(
        "admin:wallet_discountcode_change", args=[discount.pk]
    )
    edited = client.post(
        change_url,
        {
            "code": "PROMO110502",
            "amount": "150",
            "scope": "selected",
            "offering_scope": [str(paper.pk)],
            "deadline": "",
            "version": "1",
            "correlation_key": "discount-edit-110502",
            "reason": "Promotion revision",
            "_save": "Save",
        },
        secure=True,
    )
    assert edited.status_code == 302
    discount.refresh_from_db()
    assert discount.code == "PROMO110502"
    assert discount.amount == 150
    assert discount.deadline is None
    assert discount.version == 2
    assert list(
        discount.offering_scope.values_list("key", flat=True)
    ) == ["paper"]
    edit_action = ManagerAction.objects.get(
        correlation_key="discount-edit-110502"
    )
    assert edit_action.manager_id == manager.pk
    assert edit_action.target_id == str(discount.pk)
    assert edit_action.operation == "update_discount_code"
    assert edit_action.reason == "Promotion revision"
    grant.refresh_from_db()
    redemption.refresh_from_db()
    assert grant.amount == 80
    assert grant.offering_scope == ["thesis"]
    assert redemption.amount == 80
    assert redemption.offering_scope == ["thesis"]
    assert list(
        WalletLedgerEntry.objects.filter(grant=grant).values_list(
            "amount", flat=True
        )
    ) == [80]
    after_edit = redeem_discount_code(
        second, "PROMO110502", idempotency_key="promo-110503-after-edit"
    )
    assert after_edit.status == "rejected"
    assert after_edit.credit == 0
    assert not WalletGrant.objects.filter(customer=second).exists()

    expired_created = client.post(
        add_url,
        {
            "code": "EXPIRED110502",
            "amount": "25",
            "scope": "shop",
            "deadline": DEADLINE,
            "version": "1",
            "correlation_key": "discount-expired-110502",
            "reason": "Short promotion",
            "_save": "Save",
        },
        secure=True,
    )
    assert expired_created.status_code == 302
    monkeypatch.setattr(
        "wallet.redemptions.clock.now",
        lambda: datetime(2025, 3, 30, 6, 0, tzinfo=datetime_timezone.utc),
    )
    expired = redeem_discount_code(
        second, "EXPIRED110502", idempotency_key="promo-110503-expired"
    )
    assert expired.status == "rejected"
    assert expired.credit == 0
    assert not WalletGrant.objects.filter(customer=second).exists()
