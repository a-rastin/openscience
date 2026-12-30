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
    DiscountCode,
    WalletAllocation,
    WalletLedgerEntry,
)
from wallet.promotions import issue_discount_code  # noqa: E402
from wallet.redemption import redeem_discount_code  # noqa: E402
from wallet.services import (  # noqa: E402
    WalletBalance,
    reserve_installment_credit,
    reverse_installment_credit,
    spend_installment_credit,
    wallet_balance,
)


@pytest.mark.django_db
def test_reversal_after_discount_deadline_restores_original_grants_and_replays_without_extra_credit(
    monkeypatch,
):
    monkeypatch.setattr(
        settings,
        "WALLET_REDEMPTION_ACTION",
        "wallet.redemption.ProductionRedemptionAction",
    )
    manager = get_user_model().objects.create_user(
        username="manager-95070401",
        password="unused-password",
        is_staff=True,
        is_superuser=True,
    )
    thesis = Offering.objects.get(key="thesis")
    deadline = datetime(2026, 1, 2, 9, 0, tzinfo=datetime_timezone.utc)
    initial_clock = deadline - timedelta(hours=1)
    monkeypatch.setattr("wallet.redemptions.clock.now", lambda: initial_clock)
    customer = Customer.objects.create(
        telegram_id=95070401, display_name="مشتری 95070401"
    )
    issue_discount_code(
        code="DEADLINETHESIS80",
        amount=80,
        offering_scope=[thesis],
        deadline=deadline,
        actor=manager,
    )
    DiscountCode.objects.create(
        code="DEADLINESHOP100",
        amount=100,
        deadline=deadline,
    )
    assert (
        redeem_discount_code(
            customer,
            "DEADLINETHESIS80",
            idempotency_key="deadline-thesis-95070401",
        ).status
        == "confirmed"
    )
    assert (
        redeem_discount_code(
            customer,
            "DEADLINESHOP100",
            idempotency_key="deadline-shop-95070401",
        ).status
        == "confirmed"
    )

    attempt = "attempt-deadline-reversal-95070401"
    reserve_installment_credit(
        customer,
        attempt,
        kind="deposit",
        offering="thesis",
        amount_due=120,
    )
    spend_installment_credit(
        customer, attempt, retry_key="deadline-spend-95070401"
    )
    allocations = {
        allocation.grant.offering_scope[0]
        if allocation.grant.offering_scope
        else "shop": allocation
        for allocation in WalletAllocation.objects.filter(
            attempt_reference=attempt
        ).select_related("grant")
    }
    thesis_allocation = allocations["thesis"]
    unrestricted_allocation = allocations["shop"]
    original_entries = list(
        WalletLedgerEntry.objects.filter(customer=customer)
        .order_by("id")
        .values("id", "grant_id", "allocation_id", "amount")
    )
    assert [entry["amount"] for entry in original_entries] == [
        80,
        100,
        -80,
        -40,
    ]

    monkeypatch.setattr(
        "wallet.redemptions.clock.now",
        lambda: deadline + timedelta(days=2),
    )
    reversal = reverse_installment_credit(
        customer, attempt, retry_key="deadline-reverse-95070401"
    )
    assert reversal.attempt_reference == attempt
    assert reversal.reversed == 120
    assert reversal.balance == WalletBalance(available=180, allocated=0)

    entries = list(
        WalletLedgerEntry.objects.filter(customer=customer)
        .order_by("id")
        .values("id", "grant_id", "allocation_id", "amount")
    )
    assert entries[:4] == original_entries
    assert entries[4:] == [
        {
            "id": entries[4]["id"],
            "grant_id": thesis_allocation.grant_id,
            "allocation_id": thesis_allocation.pk,
            "amount": 80,
        },
        {
            "id": entries[5]["id"],
            "grant_id": unrestricted_allocation.grant_id,
            "allocation_id": unrestricted_allocation.pk,
            "amount": 40,
        },
    ]

    replay = reverse_installment_credit(
        customer, attempt, retry_key="deadline-reverse-replay-95070401"
    )
    assert replay.reversed == 0
    assert replay.balance == WalletBalance(available=180, allocated=0)
    assert list(
        WalletLedgerEntry.objects.filter(customer=customer)
        .order_by("id")
        .values("id", "grant_id", "allocation_id", "amount")
    ) == entries
    assert wallet_balance(customer) == WalletBalance(
        available=180, allocated=0
    )
