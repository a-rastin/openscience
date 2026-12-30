import os
from datetime import datetime, timezone as datetime_timezone

import pytest

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "openscience.test_settings")

import django

django.setup()

from access.models import Customer  # noqa: E402
from catalog.models import Offering  # noqa: E402
from wallet.models import WalletGrant  # noqa: E402
from wallet.services import grant_credit, reserve_installment_credit  # noqa: E402


def _grant(customer, amount, source, scope, created_at):
    grant = grant_credit(
        customer,
        amount,
        source_reference=source,
        offering_scope=scope,
    )
    WalletGrant.objects.filter(pk=grant.pk).update(created_at=created_at)
    grant.refresh_from_db()
    return grant


@pytest.mark.django_db
def test_reservation_orders_by_fewest_offerings_then_oldest_grant_then_grant_id():
    for key in ["thesis", "paper", "thesis_editing", "paper_editing"]:
        Offering.objects.get_or_create(key=key, defaults={"title": key})

    customer = Customer.objects.create(
        telegram_id=95050201, display_name="مشتری 95050201"
    )
    unrestricted = _grant(
        customer,
        10,
        "discount:SHOP",
        [],
        datetime(2026, 1, 1, tzinfo=datetime_timezone.utc),
    )
    two_offerings = _grant(
        customer,
        10,
        "discount:TWO",
        ["thesis", "paper"],
        datetime(2026, 1, 2, tzinfo=datetime_timezone.utc),
    )
    one_offering = _grant(
        customer,
        10,
        "discount:ONE",
        ["thesis"],
        datetime(2026, 1, 3, tzinfo=datetime_timezone.utc),
    )

    result = reserve_installment_credit(
        customer,
        "attempt-order-scope-95050201",
        kind="deposit",
        offering="thesis",
        amount_due=25,
    )

    assert [(item.grant_id, item.amount) for item in result.allocations] == [
        (one_offering.pk, 10),
        (two_offerings.pk, 10),
        (unrestricted.pk, 5),
    ]

    older_customer = Customer.objects.create(
        telegram_id=95050202, display_name="مشتری 95050202"
    )
    newer = _grant(
        older_customer,
        10,
        "discount:NEWER",
        ["thesis"],
        datetime(2026, 2, 2, tzinfo=datetime_timezone.utc),
    )
    older = _grant(
        older_customer,
        10,
        "discount:OLDER",
        ["thesis"],
        datetime(2026, 2, 1, tzinfo=datetime_timezone.utc),
    )

    by_age = reserve_installment_credit(
        older_customer,
        "attempt-order-age-95050202",
        kind="final_payment",
        offering="thesis",
        amount_due=15,
    )

    assert [(item.grant_id, item.amount) for item in by_age.allocations] == [
        (older.pk, 10),
        (newer.pk, 5),
    ]

    tied_customer = Customer.objects.create(
        telegram_id=95050203, display_name="مشتری 95050203"
    )
    tied_at = datetime(2026, 3, 1, 10, 0, tzinfo=datetime_timezone.utc)
    first = _grant(
        tied_customer,
        10,
        "discount:FIRST",
        ["thesis"],
        tied_at,
    )
    second = _grant(
        tied_customer,
        10,
        "discount:SECOND",
        ["thesis"],
        tied_at,
    )
    assert first.pk < second.pk

    by_id = reserve_installment_credit(
        tied_customer,
        "attempt-order-id-95050203",
        kind="deposit",
        offering="thesis",
        amount_due=15,
    )

    assert [(item.grant_id, item.amount) for item in by_id.allocations] == [
        (first.pk, 10),
        (second.pk, 5),
    ]
