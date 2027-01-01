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
from payments.services import start_deposit  # noqa: E402
from quotes.models import Quote  # noqa: E402
from wallet.services import grant_credit, wallet_balance  # noqa: E402

AT = datetime.datetime(2025, 10, 23, 12, 0, tzinfo=datetime.UTC)


@pytest.mark.django_db
def test_reserved_top_up_shows_outstanding_credit_with_receipts_and_settled_value():
    manager = get_user_model().objects.create_user(
        username="credit-manager-111201",
        password="unused-password",
        is_staff=True,
        is_superuser=True,
    )
    customer = Customer.objects.create(
        telegram_id=111201, display_name="Credit Customer 111201"
    )
    order = Order.objects.create(
        customer=customer,
        reference="credit-reserved-111201",
        title="Credit Reserved",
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
        reference="credit-top-up-attempt-111201",
        invoice_payload="credit-top-up-payload-111201",
        amount_due=100,
        credit_applied=0,
        external_amount=100,
        currency="XTR",
        status="settled",
        expires_at=AT + datetime.timedelta(minutes=30),
    )
    top_up_receipt = PaymentReceipt.objects.create(
        customer=customer,
        attempt=top_up_attempt,
        purpose="top_up",
        currency="XTR",
        amount=100,
        credit_applied=0,
        invoice_payload="credit-top-up-payload-111201",
        telegram_payment_charge_id="credit-top-up-charge-111201",
        provider_payment_charge_id="",
        evidence={},
        created_at=AT,
    )
    grant_credit(
        customer,
        100,
        source_reference=f"top-up-receipt:{top_up_receipt.pk}",
        offering_scope=[],
    )
    with connection.cursor() as cursor:
        cursor.execute(
            "UPDATE wallet_walletledgerentry SET created_at = %s WHERE customer_id = %s",
            [AT, customer.pk],
        )
    checkout = start_deposit(customer, order.reference)
    assert checkout["invoice"]["amount"] == 325
    balance = wallet_balance(customer)
    assert balance.available == 0
    assert balance.allocated == 100

    client = Client()
    client.force_login(manager)
    params = {"start": "1404/08/01", "end": "1404/08/01"}

    receipts = client.get(
        reverse("external_stars_report"), params, secure=True
    )
    assert receipts.status_code == 200
    assert re.search(
        r'<dd id="net-stars">100</dd>', receipts.content.decode()
    )

    settled = client.get(
        reverse("settled_value_report"), params, secure=True
    )
    assert settled.status_code == 200
    assert re.search(
        r'<dd id="net-settled">0</dd>', settled.content.decode()
    )

    credit = client.get(reverse("wallet_credit_report"), params, secure=True)
    assert credit.status_code == 200
    assert re.search(
        r'<dd id="outstanding-credit">100</dd>', credit.content.decode()
    )
