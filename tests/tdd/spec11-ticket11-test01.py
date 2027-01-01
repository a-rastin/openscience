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
from outbox import clock  # noqa: E402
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
from wallet.models import WalletLedgerEntry  # noqa: E402
from wallet.services import grant_credit  # noqa: E402

AT = datetime.datetime(2025, 10, 23, 12, 0, tzinfo=datetime.UTC)


@pytest.mark.django_db
def test_settled_value_counts_mixed_deposit_once_without_top_up():
    monkeypatch_at = AT
    manager = get_user_model().objects.create_user(
        username="settled-manager-111101",
        password="unused-password",
        is_staff=True,
        is_superuser=True,
    )
    customer = Customer.objects.create(
        telegram_id=111101, display_name="Settled Customer 111101"
    )
    order = Order.objects.create(
        customer=customer,
        reference="settled-deposit-111101",
        title="Settled Deposit",
        researcher_name="Researcher",
        state="awaiting_deposit",
        offering="thesis",
        version=1,
        intake_completed=True,
    )
    quote = Quote.objects.create(
        order=order, option="rush", total=850, duration=3
    )
    PaymentObligation.objects.create(
        quote=quote, kind="deposit", amount=425
    )
    PaymentObligation.objects.create(
        quote=quote, kind="final_payment", amount=425
    )
    grant_credit(
        customer,
        100,
        source_reference="top-up-receipt:py-111101",
        offering_scope=[],
    )
    top_up_attempt = PaymentAttempt.objects.create(
        customer=customer,
        purpose="top_up",
        reference="top-up-attempt-111101",
        invoice_payload="top-up-payload-111101",
        amount_due=100,
        credit_applied=0,
        external_amount=100,
        currency="XTR",
        status="settled",
        expires_at=monkeypatch_at + datetime.timedelta(minutes=30),
    )
    top_up_receipt = PaymentReceipt.objects.create(
        customer=customer,
        attempt=top_up_attempt,
        purpose="top_up",
        currency="XTR",
        amount=100,
        credit_applied=0,
        invoice_payload="top-up-payload-111101",
        telegram_payment_charge_id="top-up-charge-111101",
        provider_payment_charge_id="",
        evidence={},
    )

    checkout = start_deposit(customer, order.reference)
    payload = checkout["invoice"]["payload"]
    assert handle_precheckout(
        customer,
        {
            "id": "pre-111101",
            "invoice_payload": payload,
            "currency": "XTR",
            "total_amount": 325,
            "from": {"id": 111101},
        },
    ) == {"ok": True}
    handle_successful_payment(
        customer,
        {
            "telegram_payment_charge_id": "deposit-charge-111101",
            "invoice_payload": payload,
            "currency": "XTR",
            "total_amount": 325,
            "from": {"id": 111101},
        },
    )
    deposit_receipt = PaymentReceipt.objects.get(
        telegram_payment_charge_id="deposit-charge-111101"
    )
    with connection.cursor() as cursor:
        cursor.execute(
            "UPDATE payments_paymentreceipt SET created_at = %s WHERE customer_id = %s",
            [AT, customer.pk],
        )
        cursor.execute(
            "UPDATE wallet_walletledgerentry SET created_at = %s WHERE customer_id = %s",
            [AT, customer.pk],
        )
    spend_entry = WalletLedgerEntry.objects.get(
        customer=customer, allocation__isnull=False
    )
    assert spend_entry.amount == -100

    client = Client()
    client.force_login(manager)
    page = client.get(
        reverse("admin:settled_value_report"),
        {"start": "1404/08/01", "end": "1404/08/01"},
        secure=True,
    )
    assert page.status_code == 200
    html = page.content.decode()
    assert re.search(r'<dd id="net-settled">425</dd>', html)
    assert re.search(r'<dd id="purpose-deposit-net">425</dd>', html)
    assert re.search(r'<dd id="source-deposit-wallet-net">100</dd>', html)
    assert re.search(r'<dd id="source-deposit-external-net">325</dd>', html)
    assert (
        reverse("admin:payments_paymentreceipt_change", args=[deposit_receipt.pk])
        in html
    )
    assert (
        reverse("admin:wallet_walletledgerentry_change", args=[spend_entry.pk])
        in html
    )
    assert (
        reverse("admin:payments_paymentreceipt_change", args=[top_up_receipt.pk])
        not in html
    )
