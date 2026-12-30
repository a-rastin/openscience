import os
from datetime import datetime, timedelta, timezone as datetime_timezone

import pytest

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "openscience.test_settings")

import django

django.setup()

from django.conf import settings  # noqa: E402
from django.contrib.auth import get_user_model  # noqa: E402

from access.models import Customer  # noqa: E402
from catalog.models import Offering  # noqa: E402
from wallet.models import (  # noqa: E402
    DiscountCodeRedemption,
    WalletGrant,
    WalletLedgerEntry,
)
from wallet.promotions import (  # noqa: E402
    issue_discount_code,
    update_discount_code,
)
from wallet.redemption import redeem_discount_code  # noqa: E402


@pytest.mark.django_db
def test_grant_snapshots_amount_and_scope_and_later_edits_or_deadline_do_not_reopen_redemption(
    monkeypatch,
):
    monkeypatch.setattr(
        settings,
        "WALLET_REDEMPTION_ACTION",
        "wallet.redemption.ProductionRedemptionAction",
    )
    manager = get_user_model().objects.create_user(
        username="manager-95070441",
        password="unused-password",
        is_staff=True,
        is_superuser=True,
    )
    thesis = Offering.objects.get(key="thesis")
    paper = Offering.objects.get(key="paper")
    now = datetime(2026, 12, 30, 10, 0, tzinfo=datetime_timezone.utc)
    monkeypatch.setattr("wallet.redemptions.clock.now", lambda: now)
    customer = Customer.objects.create(
        telegram_id=95070441, display_name="مشتری 95070441"
    )
    code = issue_discount_code(
        code="SNAP80",
        amount=80,
        offering_scope=[thesis],
        deadline=now + timedelta(days=1),
        actor=manager,
    )

    outcome = redeem_discount_code(
        customer, "SNAP80", idempotency_key="snapshot-key-95070441"
    )
    assert outcome.status == "confirmed"
    assert outcome.credit == 80
    redemption = DiscountCodeRedemption.objects.get(discount_code=code)
    grant = redemption.grant
    assert grant.amount == 80
    assert grant.offering_scope == ["thesis"]
    assert redemption.amount == 80
    assert redemption.offering_scope == ["thesis"]
    assert list(
        WalletLedgerEntry.objects.filter(grant=grant).values_list(
            "amount", flat=True
        )
    ) == [80]

    update_discount_code(
        code.pk,
        expected_version=1,
        code="RENAMED150",
        amount=150,
        offering_scope=[paper],
        deadline=now - timedelta(days=2),
        actor=manager,
    )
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

    monkeypatch.setattr(
        "wallet.redemptions.clock.now",
        lambda: now + timedelta(days=30),
    )
    for key, supplied in [
        ("snapshot-key-95070441", "SNAP80"),
        ("fresh-key-95070441", "SNAP80"),
        ("fresh-key-renamed-95070441", "RENAMED150"),
    ]:
        rejected = redeem_discount_code(
            customer, supplied, idempotency_key=key
        )
        if key == "snapshot-key-95070441":
            assert rejected.status == "confirmed"
            assert rejected.credit == 80
        else:
            assert rejected.status == "rejected"
            assert rejected.credit == 0
        assert WalletGrant.objects.filter(customer=customer).count() == 1
        assert WalletLedgerEntry.objects.filter(customer=customer).count() == 1
        assert DiscountCodeRedemption.objects.filter(discount_code=code).count() == 1


@pytest.mark.django_db
def test_expired_unredeemed_code_rejects_without_credit(monkeypatch):
    monkeypatch.setattr(
        settings,
        "WALLET_REDEMPTION_ACTION",
        "wallet.redemption.ProductionRedemptionAction",
    )
    manager = get_user_model().objects.create_user(
        username="manager-95070442",
        password="unused-password",
        is_staff=True,
        is_superuser=True,
    )
    now = datetime(2026, 12, 30, 10, 0, tzinfo=datetime_timezone.utc)
    code = issue_discount_code(
        code="LATE25",
        amount=25,
        offering_scope=[Offering.objects.get(key="paper")],
        deadline=now,
        actor=manager,
    )
    customer = Customer.objects.create(
        telegram_id=95070442, display_name="مشتری 95070442"
    )
    monkeypatch.setattr(
        "wallet.redemptions.clock.now",
        lambda: now + timedelta(seconds=1),
    )

    outcome = redeem_discount_code(
        customer, code.code, idempotency_key="late-key-95070442"
    )
    assert outcome.status == "rejected"
    assert outcome.credit == 0
    assert WalletGrant.objects.count() == 0
    assert WalletLedgerEntry.objects.count() == 0
    assert DiscountCodeRedemption.objects.count() == 0
