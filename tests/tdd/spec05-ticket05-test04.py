import os

import pytest

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "openscience.test_settings")

import django

django.setup()

from access.models import Customer  # noqa: E402
from catalog.models import Offering  # noqa: E402
from wallet.models import WalletAllocation, WalletReservation  # noqa: E402
from wallet.services import (  # noqa: E402
    ReservationConflict,
    WalletBalance,
    grant_credit,
    reserve_installment_credit,
    wallet_balance,
)


@pytest.mark.django_db
def test_resuming_an_attempt_returns_original_split_and_rejects_conflicting_details():
    customer = Customer.objects.create(
        telegram_id=95050401, display_name="مشتری 95050401"
    )
    grant_credit(
        customer, 50, source_reference="discount:START50", offering_scope=[]
    )

    first = reserve_installment_credit(
        customer,
        "attempt-95050401",
        kind="deposit",
        offering="thesis",
        amount_due=120,
    )
    assert first.credit_applied == 50
    assert first.stars_due == 70
    assert [item.amount for item in first.allocations] == [50]

    grant_credit(
        customer, 100, source_reference="discount:LATER100", offering_scope=[]
    )
    resumed = reserve_installment_credit(
        customer,
        "attempt-95050401",
        kind="deposit",
        offering=Offering.objects.get(key="thesis"),
        amount_due=120,
    )

    assert resumed == first
    assert WalletAllocation.objects.filter(
        attempt_reference="attempt-95050401"
    ).count() == 1
    assert WalletReservation.objects.filter(
        attempt_reference="attempt-95050401"
    ).count() == 1
    assert wallet_balance(customer) == WalletBalance(
        available=100, allocated=50
    )

    for kwargs in [
        {"kind": "deposit", "offering": "thesis", "amount_due": 121},
        {"kind": "final_payment", "offering": "thesis", "amount_due": 120},
        {"kind": "deposit", "offering": "paper", "amount_due": 120},
    ]:
        with pytest.raises(ReservationConflict):
            reserve_installment_credit(
                customer, "attempt-95050401", **kwargs
            )

    other_customer = Customer.objects.create(
        telegram_id=95050402, display_name="مشتری 95050402"
    )
    grant_credit(
        other_customer,
        100,
        source_reference="discount:OTHER100",
        offering_scope=[],
    )
    with pytest.raises(ReservationConflict):
        reserve_installment_credit(
            other_customer,
            "attempt-95050401",
            kind="deposit",
            offering="thesis",
            amount_due=120,
        )

    assert WalletAllocation.objects.filter(
        attempt_reference="attempt-95050401"
    ).count() == 1
    assert WalletReservation.objects.count() == 1
    assert wallet_balance(other_customer) == WalletBalance(
        available=100, allocated=0
    )


@pytest.mark.django_db
def test_resuming_an_unfunded_attempt_keeps_the_zero_credit_split_after_new_credit():
    customer = Customer.objects.create(
        telegram_id=95050403, display_name="مشتری 95050403"
    )
    first = reserve_installment_credit(
        customer,
        "attempt-95050403",
        kind="final_payment",
        offering="paper",
        amount_due=425,
    )
    assert first.allocations == ()
    assert first.credit_applied == 0
    assert first.stars_due == 425

    grant_credit(
        customer, 500, source_reference="discount:NEW500", offering_scope=[]
    )
    resumed = reserve_installment_credit(
        customer,
        "attempt-95050403",
        kind="final_payment",
        offering="paper",
        amount_due=425,
    )

    assert resumed == first
    assert WalletAllocation.objects.count() == 0
    assert WalletReservation.objects.count() == 1
    assert wallet_balance(customer) == WalletBalance(
        available=500, allocated=0
    )
