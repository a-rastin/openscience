import os

import pytest

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "openscience.test_settings")

import django

django.setup()

from access.models import Customer  # noqa: E402
from wallet.models import (  # noqa: E402
    WalletAllocation,
    WalletLedgerEntry,
)
from wallet.services import (  # noqa: E402
    WalletBalance,
    grant_credit,
    release_installment_credit,
    reserve_installment_credit,
    wallet_balance,
)


@pytest.mark.django_db
def test_late_release_keeps_spent_and_pending_allocations_intact():
    customer = Customer.objects.create(
        telegram_id=9506106, display_name="مشتری 9506106"
    )
    thesis = grant_credit(
        customer,
        80,
        source_reference="discount:SETTLEDTHESIS80",
        offering_scope=["thesis"],
    )
    unrestricted = grant_credit(
        customer,
        100,
        source_reference="discount:SETTLEDSHOP100",
        offering_scope=[],
    )
    settled_attempt = "attempt-settled-9506106"
    reserve_installment_credit(
        customer,
        settled_attempt,
        kind="deposit",
        offering="thesis",
        amount_due=120,
    )
    WalletAllocation.objects.filter(
        attempt_reference=settled_attempt
    ).update(status="spent")
    WalletLedgerEntry.objects.create(
        customer=customer, grant=thesis, amount=-80
    )
    WalletLedgerEntry.objects.create(
        customer=customer, grant=unrestricted, amount=-40
    )
    assert wallet_balance(customer) == WalletBalance(
        available=60, allocated=0
    )

    pending_attempt = "attempt-pending-9506106"
    reserve_installment_credit(
        customer,
        pending_attempt,
        kind="final_payment",
        offering="thesis",
        amount_due=25,
    )
    assert wallet_balance(customer) == WalletBalance(
        available=35, allocated=25
    )

    late = release_installment_credit(customer, settled_attempt)

    assert late.released == 0
    assert late.balance == WalletBalance(available=35, allocated=25)
    assert list(
        WalletAllocation.objects.filter(
            attempt_reference=settled_attempt
        )
        .order_by("id")
        .values_list("status", flat=True)
    ) == ["spent", "spent"]
    assert list(
        WalletAllocation.objects.filter(
            attempt_reference=pending_attempt
        )
        .order_by("id")
        .values_list("grant_id", "amount", "status")
    ) == [(unrestricted.pk, 25, "allocated")]
    assert list(
        WalletLedgerEntry.objects.filter(customer=customer)
        .order_by("id")
        .values_list("amount", flat=True)
    ) == [80, 100, -80, -40]
