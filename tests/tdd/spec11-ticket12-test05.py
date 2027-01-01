import datetime
import os
import re

import pytest

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "openscience.test_settings")

import django

django.setup()

from django.contrib.auth import get_user_model  # noqa: E402
from django.test import Client  # noqa: E402
from django.urls import reverse  # noqa: E402

from access.models import Customer  # noqa: E402
from wallet.models import (  # noqa: E402
    WalletAllocation,
    WalletGrant,
    WalletLedgerEntry,
)

OPENING_AT = datetime.datetime(2025, 10, 23, 12, 0, tzinfo=datetime.UTC)
RANGE_AT = datetime.datetime(2025, 10, 24, 12, 0, tzinfo=datetime.UTC)


@pytest.mark.django_db
def test_outstanding_credit_includes_opening_balance_and_links_contributing_grants():
    manager = get_user_model().objects.create_user(
        username="credit-manager-111205",
        password="unused-password",
        is_staff=True,
        is_superuser=True,
    )
    customer = Customer.objects.create(
        telegram_id=111205, display_name="Sources Credit Customer 111205"
    )

    discount_grant = WalletGrant.objects.create(
        customer=customer,
        source_reference="discount:credit-sources-111205",
        amount=80,
        offering_scope=["thesis"],
        created_at=OPENING_AT,
    )
    WalletLedgerEntry.objects.create(
        customer=customer,
        grant=discount_grant,
        amount=80,
        created_at=OPENING_AT,
    )
    discount_allocation = WalletAllocation.objects.create(
        grant=discount_grant,
        attempt_reference="credit-discount-spend-111205",
        amount=30,
        status="spent",
        created_at=OPENING_AT,
    )
    WalletLedgerEntry.objects.create(
        customer=customer,
        grant=discount_grant,
        allocation=discount_allocation,
        amount=-30,
        created_at=OPENING_AT,
    )
    WalletLedgerEntry.objects.create(
        customer=customer,
        grant=discount_grant,
        allocation=discount_allocation,
        amount=30,
        created_at=RANGE_AT,
    )

    referral_grant = WalletGrant.objects.create(
        customer=customer,
        source_reference="referral-reward:credit-sources-order-111205",
        amount=100,
        offering_scope=[],
        created_at=OPENING_AT,
    )
    WalletLedgerEntry.objects.create(
        customer=customer,
        grant=referral_grant,
        amount=100,
        created_at=OPENING_AT,
    )
    referral_allocation = WalletAllocation.objects.create(
        grant=referral_grant,
        attempt_reference="credit-referral-spend-111205",
        amount=60,
        status="spent",
        created_at=OPENING_AT,
    )
    WalletLedgerEntry.objects.create(
        customer=customer,
        grant=referral_grant,
        allocation=referral_allocation,
        amount=-60,
        created_at=OPENING_AT,
    )
    WalletAllocation.objects.create(
        grant=referral_grant,
        attempt_reference="credit-referral-reserved-111205",
        amount=25,
        status="allocated",
        created_at=RANGE_AT,
    )

    manager_grant = WalletGrant.objects.create(
        customer=customer,
        source_reference="manager-adjustment:credit-sources-111205",
        amount=40,
        offering_scope=[],
        created_at=RANGE_AT,
    )
    WalletLedgerEntry.objects.create(
        customer=customer,
        grant=manager_grant,
        amount=40,
        created_at=RANGE_AT,
    )

    client = Client()
    client.force_login(manager)
    page = client.get(
        reverse("wallet_credit_report"),
        {"start": "1404/08/02", "end": "1404/08/02"},
        secure=True,
    )
    assert page.status_code == 200
    html = page.content.decode()
    assert re.search(r'<dd id="opening-credit">90</dd>', html)
    assert re.search(r'<dd id="period-credit">70</dd>', html)
    assert re.search(r'<dd id="outstanding-credit">160</dd>', html)

    grants = [
        (discount_grant, "discount_code", "thesis", 80),
        (referral_grant, "referral_reward", "shop-wide", 40),
        (manager_grant, "manager_adjustment", "shop-wide", 40),
    ]
    for grant, source, scope, outstanding in grants:
        assert re.search(
            rf'<section id="grant-{grant.pk}"[^>]*data-source="{source}"'
            rf'[^>]*data-offering-scope="{scope}"'
            rf'[^>]*data-outstanding="{outstanding}"',
            html,
        )
        assert (
            reverse("admin:wallet_walletgrant_change", args=[grant.pk])
            in html
        )
        assert re.search(
            rf'<span id="grant-{grant.pk}-outstanding">{outstanding}</span>',
            html,
        )
    assert "Discount Code" in html
    assert "Referral Reward" in html
    assert "Manager adjustment" in html

    entries = [
        {
            "id": int(entry_id),
            "grant": int(grant_id),
            "kind": kind,
            "period": period,
            "amount": int(amount),
            "href": href,
        }
        for entry_id, grant_id, kind, period, amount, href in re.findall(
            r'<li data-entry="(\d+)" data-grant="(\d+)" data-kind="([^"]+)" '
            r'data-period="([^"]+)" data-amount="(-?\d+)">\s*<a href="([^"]+)"',
            html,
        )
    ]
    assert len(entries) == 6
    assert [
        entry["amount"]
        for entry in entries
        if entry["period"] == "opening"
    ] == [80, -30, 100, -60]
    assert [
        entry["amount"]
        for entry in entries
        if entry["period"] == "range"
    ] == [30, 40]
    assert sum(entry["amount"] for entry in entries) == 160
    ledger_ids = set(
        WalletLedgerEntry.objects.filter(customer=customer).values_list(
            "pk", flat=True
        )
    )
    for entry in entries:
        assert entry["id"] in ledger_ids
        assert entry["href"] == reverse(
            "admin:wallet_walletledgerentry_change", args=[entry["id"]]
        )
