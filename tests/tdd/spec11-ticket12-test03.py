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
from orders.services import decline_order  # noqa: E402
from outbox import clock  # noqa: E402
from outbox.models import OutboxWork, RefundPortion  # noqa: E402
from outbox.worker import process_outbox_work  # noqa: E402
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

TOP_UP_AT = datetime.datetime(2025, 10, 23, 12, 0, tzinfo=datetime.UTC)
SETTLED_AT = datetime.datetime(2025, 10, 24, 12, 0, tzinfo=datetime.UTC)
REVERSED_AT = datetime.datetime(2025, 10, 25, 12, 0, tzinfo=datetime.UTC)


class SuccessTelegram:
    def refund_stars(self, user_id, telegram_payment_charge_id):
        return True


@pytest.mark.django_db
def test_refunded_deposit_restores_credit_and_keeps_grant_restrictions_visible(
    monkeypatch,
):
    monkeypatch.setattr(clock, "now", lambda: REVERSED_AT)
    manager = get_user_model().objects.create_user(
        username="credit-manager-111203",
        password="unused-password",
        is_staff=True,
        is_superuser=True,
    )
    customer = Customer.objects.create(
        telegram_id=111203, display_name="Refund Credit Customer 111203"
    )
    order = Order.objects.create(
        customer=customer,
        reference="credit-refund-111203",
        title="Credit Refund",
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
        reference="credit-refund-top-up-111203",
        invoice_payload="credit-refund-top-up-payload-111203",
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
        invoice_payload="credit-refund-top-up-payload-111203",
        telegram_payment_charge_id="credit-refund-top-up-charge-111203",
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
            "id": "pre-111203",
            "invoice_payload": payload,
            "currency": "XTR",
            "total_amount": 325,
            "from": {"id": 111203},
        },
    ) == {"ok": True}
    handle_successful_payment(
        customer,
        {
            "telegram_payment_charge_id": "credit-refund-deposit-111203",
            "invoice_payload": payload,
            "currency": "XTR",
            "total_amount": 325,
            "from": {"id": 111203},
        },
    )
    decline_order(
        order.pk,
        reviewed_version=1,
        actor=manager,
        correlation_key="credit-refund-decline-111203",
        reason="Declined for Wallet credit reporting test",
    )
    work = OutboxWork.objects.get(
        work_type="refund", payload__order_reference=order.reference
    )
    processed = process_outbox_work(
        work.pk, telegram=SuccessTelegram(), now=REVERSED_AT
    )
    assert processed.status == "completed"
    reversal = WalletLedgerEntry.objects.get(
        customer=customer,
        allocation_id__isnull=False,
        amount__gt=0,
    )
    assert {
        portion.status for portion in RefundPortion.objects.filter(work=work)
    } == {"completed"}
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
            "WHERE customer_id = %s AND allocation_id IS NOT NULL AND amount < 0",
            [SETTLED_AT, customer.pk],
        )
        cursor.execute(
            "UPDATE wallet_walletledgerentry SET created_at = %s WHERE id = %s",
            [REVERSED_AT, reversal.pk],
        )
        cursor.execute(
            "UPDATE outbox_refundportion SET updated_at = %s WHERE work_id = %s",
            [REVERSED_AT, work.pk],
        )

    client = Client()
    client.force_login(manager)
    params = {"start": "1404/08/01", "end": "1404/08/03"}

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
    settled_html = settled.content.decode()
    assert re.search(r'<dd id="net-settled">0</dd>', settled_html)
    assert re.search(
        r'<dd id="purpose-deposit-net">0</dd>', settled_html
    )

    credit = client.get(reverse("wallet_credit_report"), params, secure=True)
    assert credit.status_code == 200
    html = credit.content.decode()
    assert re.search(r'<dd id="outstanding-credit">100</dd>', html)
    assert re.search(
        rf'<section id="grant-{grant.pk}"[^>]*data-offering-scope="shop-wide"',
        html,
    )
    assert re.search(
        rf'<span id="grant-{grant.pk}-scope">Shop-wide</span>', html
    )
    assert re.search(
        rf'<span id="grant-{grant.pk}-outstanding">100</span>', html
    )
    assert (
        reverse(
            "admin:wallet_walletledgerentry_change", args=[reversal.pk]
        )
        in html
    )
