import os

import pytest

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "openscience.test_settings")

import django

django.setup()

from django.db import transaction  # noqa: E402

from access.models import Customer  # noqa: E402
from wallet.models import (  # noqa: E402
    WalletAllocation,
    WalletLedgerEntry,
    WalletReservation,
)
from wallet.services import (  # noqa: E402
    WalletBalance,
    grant_credit,
    reserve_installment_credit,
    spend_installment_credit,
    wallet_balance,
)


class RollbackSettlement(Exception):
    pass


@pytest.mark.django_db
def test_partial_and_full_credit_settlements_commit_and_outer_rollback_leaves_reservation_intact():
    partial_customer = Customer.objects.create(
        telegram_id=95070201, display_name="مشتری 95070201"
    )
    grant_credit(
        partial_customer,
        100,
        source_reference="discount:PARTIAL100",
        offering_scope=[],
    )
    partial_attempt = "attempt-partial-95070201"
    partial = reserve_installment_credit(
        partial_customer,
        partial_attempt,
        kind="deposit",
        offering="thesis",
        amount_due=425,
    )
    assert partial.credit_applied == 100
    assert partial.stars_due == 325

    full_customer = Customer.objects.create(
        telegram_id=95070202, display_name="مشتری 95070202"
    )
    grant_credit(
        full_customer,
        120,
        source_reference="discount:FULL120",
        offering_scope=[],
    )
    full_attempt = "attempt-full-95070202"
    full = reserve_installment_credit(
        full_customer,
        full_attempt,
        kind="final_payment",
        offering="thesis",
        amount_due=120,
    )
    assert full.credit_applied == 120
    assert full.stars_due == 0

    with pytest.raises(RollbackSettlement):
        with transaction.atomic():
            rolled_back = spend_installment_credit(
                full_customer,
                full_attempt,
                retry_key="rollback-full-95070202",
            )
            assert rolled_back.spent == 120
            raise RollbackSettlement()

    assert WalletReservation.objects.filter(
        attempt_reference=full_attempt
    ).exists()
    assert list(
        WalletAllocation.objects.filter(attempt_reference=full_attempt)
        .order_by("id")
        .values_list("amount", "status")
    ) == [(120, "allocated")]
    assert list(
        WalletLedgerEntry.objects.filter(customer=full_customer)
        .order_by("id")
        .values_list("amount", flat=True)
    ) == [120]
    assert wallet_balance(full_customer) == WalletBalance(
        available=0, allocated=120
    )

    partial_spend = spend_installment_credit(
        partial_customer,
        partial_attempt,
        retry_key="partial-95070201",
    )
    assert partial_spend.attempt_reference == partial_attempt
    assert partial_spend.spent == 100
    assert partial_spend.balance == WalletBalance(available=0, allocated=0)
    assert list(
        WalletLedgerEntry.objects.filter(customer=partial_customer)
        .order_by("id")
        .values_list("amount", flat=True)
    ) == [100, -100]
    assert list(
        WalletAllocation.objects.filter(attempt_reference=partial_attempt)
        .order_by("id")
        .values_list("amount", "status")
    ) == [(100, "spent")]

    full_spend = spend_installment_credit(
        full_customer,
        full_attempt,
        retry_key="full-95070202",
    )
    assert full_spend.spent == 120
    assert full_spend.balance == WalletBalance(available=0, allocated=0)
    assert list(
        WalletLedgerEntry.objects.filter(customer=full_customer)
        .order_by("id")
        .values_list("amount", flat=True)
    ) == [120, -120]
    assert list(
        WalletAllocation.objects.filter(attempt_reference=full_attempt)
        .order_by("id")
        .values_list("amount", "status")
    ) == [(120, "spent")]
