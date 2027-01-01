import datetime
import os
import re

import pytest

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "openscience.test_settings")

import django

django.setup()

from django.contrib.auth import get_user_model  # noqa: E402
from django.db import connection  # noqa: E402
from django.test import Client  # noqa: E402
from django.urls import reverse  # noqa: E402

from access.models import Customer  # noqa: E402
from orders.models import Order  # noqa: E402
from payments.models import (  # noqa: E402
    PaymentAttempt,
    PaymentObligation,
    PaymentReceipt,
)
from payments.services import (  # noqa: E402
    handle_precheckout,
    handle_successful_payment,
    start_deposit,
)
from quotes.models import Quote  # noqa: E402
from wallet.models import WalletGrant, WalletLedgerEntry  # noqa: E402
from wallet.services import grant_credit  # noqa: E402

TOP_UP_AT = datetime.datetime(2025, 10, 23, 12, 0, tzinfo=datetime.UTC)
SETTLED_AT = datetime.datetime(2025, 10, 24, 12, 0, tzinfo=datetime.UTC)


@pytest.mark.django_db
def test_settled_mixed_deposit_reconciles_receipts_settled_value_and_credit_links():
    manager = get_user_model().objects.create_user(
        username="credit-manager-111202",
        password="unused-password",
        is_staff=True,
        is_superuser=True,
    )
    customer = Customer.objects.create(
        telegram_id=111202, display_name="Settled Credit Customer 111202"
    )
    order = Order.objects.create(
        customer=customer,
        reference="credit-settled-111202",
        title="Credit Settled",
        researcher_name="Researcher",
        state="awaiting_deposit",
        offering="thesis",
        version=1,
        intake_completed=True,
    )
    quote = Quote.objects.create(
        order=order, option="rush", total=850, duration=3
    )
    PaymentObligation.objects.create(quote=quote, kind="deposit", amount=425)
    PaymentObligation.objects.create(
        quote=quote, kind="final_payment", amount=425
    )
    top_up_attempt = PaymentAttempt.objects.create(
        customer=customer,
        purpose="top_up",
        reference="credit-settle-top-up-111202",
        invoice_payload="credit-settle-top-up-payload-111202",
        amount_due=100,
        credit_applied=0,
        external_amount=100,
        currency="XTR",
        status="settled",
        expires_at=TOP_UP_AT + datetime.timedelta(minutes=30),
    )
    top_up_receipt = PaymentReceipt.objects.create(
        customer=customer,
        attempt=top_up_attempt,
        purpose="top_up",
        currency="XTR",
        amount=100,
        credit_applied=0,
        invoice_payload="credit-settle-top-up-payload-111202",
        telegram_payment_charge_id="credit-settle-top-up-charge-111202",
        provider_payment_charge_id="",
        evidence={},
    )
    grant = grant_credit(
        customer,
        100,
        source_reference=f"top-up-receipt:{top_up_receipt.pk}",
        offering_scope=[],
    )
    checkout = start_deposit(customer, order.reference)
    payload = checkout["invoice"]["payload"]
    assert handle_precheckout(
        customer,
        {
            "id": "pre-111202",
            "invoice_payload": payload,
            "currency": "XTR",
            "total_amount": 325,
            "from": {"id": 111202},
        },
    ) == {"ok": True}
    handle_successful_payment(
        customer,
        {
            "telegram_payment_charge_id": "credit-settle-deposit-111202",
            "invoice_payload": payload,
            "currency": "XTR",
            "total_amount": 325,
            "from": {"id": 111202},
        },
    )
    with connection.cursor() as cursor:
        cursor.execute(
            "UPDATE payments_paymentreceipt SET created_at = %s WHERE id = %s",
            [TOP_UP_AT, top_up_receipt.pk],
        )
        cursor.execute(
            "UPDATE payments_paymentreceipt SET created_at = %s "
            "WHERE customer_id = %s AND purpose = 'deposit'",
            [SETTLED_AT, customer.pk],
        )
        cursor.execute(
            "UPDATE wallet_walletledgerentry SET created_at = %s "
            "WHERE customer_id = %s AND allocation_id IS NULL",
            [TOP_UP_AT, customer.pk],
        )
        cursor.execute(
            "UPDATE wallet_walletledgerentry SET created_at = %s "
            "WHERE customer_id = %s AND allocation_id IS NOT NULL",
            [SETTLED_AT, customer.pk],
        )

    client = Client()
    client.force_login(manager)
    params = {"start": "1404/08/01", "end": "1404/08/02"}

    receipts = client.get(
        reverse("external_stars_report"), params, secure=True
    )
    assert receipts.status_code == 200
    assert re.search(
        r'<dd id="net-stars">425</dd>', receipts.content.decode()
    )

    settled = client.get(
        reverse("settled_value_report"), params, secure=True
    )
    assert settled.status_code == 200
    settled_html = settled.content.decode()
    assert re.search(r'<dd id="net-settled">425</dd>', settled_html)
    assert re.search(
        r'<dd id="purpose-deposit-net">425</dd>', settled_html
    )

    credit = client.get(reverse("wallet_credit_report"), params, secure=True)
    assert credit.status_code == 200
    html = credit.content.decode()
    assert re.search(r'<dd id="outstanding-credit">0</dd>', html)
    assert 'href="#wallet-credit-detail"' in html
    assert (
        reverse("admin:wallet_walletgrant_change", args=[grant.pk]) in html
    )
    entries = list(
        WalletLedgerEntry.objects.filter(customer=customer).order_by("id")
    )
    assert len(entries) == 2
    for entry in entries:
        assert (
            reverse(
                "admin:wallet_walletledgerentry_change", args=[entry.pk]
            )
            in html
        )
        assert re.search(
            rf'<li data-entry="{entry.pk}"[^>]*data-amount="{entry.amount}"',
            html,
        )
