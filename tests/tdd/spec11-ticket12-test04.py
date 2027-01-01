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
from outbox.models import OutboxWork  # noqa: E402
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
from wallet.models import (  # noqa: E402
    WalletAllocation,
    WalletGrant,
    WalletLedgerEntry,
)
from wallet.services import grant_credit  # noqa: E402

TOP_UP_AT = datetime.datetime(2025, 10, 23, 12, 0, tzinfo=datetime.UTC)
SETTLED_AT = datetime.datetime(2025, 10, 24, 12, 0, tzinfo=datetime.UTC)
REVERSED_AT = datetime.datetime(2025, 10, 25, 12, 0, tzinfo=datetime.UTC)
LATER_AT = datetime.datetime(2025, 10, 26, 12, 0, tzinfo=datetime.UTC)
LATER_SPEND_AT = datetime.datetime(2025, 10, 27, 12, 0, tzinfo=datetime.UTC)


class SuccessTelegram:
    def refund_stars(self, user_id, telegram_payment_charge_id):
        return True


@pytest.mark.django_db
def test_reopened_cutoffs_keep_historical_totals_and_credit_report_is_read_only(
    monkeypatch,
):
    monkeypatch.setattr(clock, "now", lambda: REVERSED_AT)
    manager = get_user_model().objects.create_user(
        username="credit-manager-111204",
        password="unused-password",
        is_staff=True,
        is_superuser=True,
    )
    customer = Customer.objects.create(
        telegram_id=111204, display_name="History Credit Customer 111204"
    )
    order = Order.objects.create(
        customer=customer,
        reference="credit-history-111204",
        title="Credit History",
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
        reference="credit-history-top-up-111204",
        invoice_payload="credit-history-top-up-payload-111204",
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
        invoice_payload="credit-history-top-up-payload-111204",
        telegram_payment_charge_id="credit-history-top-up-charge-111204",
        provider_payment_charge_id="",
        evidence={},
    )
    grant_credit(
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
            "id": "pre-111204",
            "invoice_payload": payload,
            "currency": "XTR",
            "total_amount": 325,
            "from": {"id": 111204},
        },
    ) == {"ok": True}
    handle_successful_payment(
        customer,
        {
            "telegram_payment_charge_id": "credit-history-deposit-111204",
            "invoice_payload": payload,
            "currency": "XTR",
            "total_amount": 325,
            "from": {"id": 111204},
        },
    )
    decline_order(
        order.pk,
        reviewed_version=1,
        actor=manager,
        correlation_key="credit-history-decline-111204",
        reason="Declined for historical credit report test",
    )
    work = OutboxWork.objects.get(
        work_type="refund", payload__order_reference=order.reference
    )
    assert (
        process_outbox_work(
            work.pk, telegram=SuccessTelegram(), now=REVERSED_AT
        ).status
        == "completed"
    )
    reversal = WalletLedgerEntry.objects.get(
        customer=customer,
        allocation_id__isnull=False,
        amount__gt=0,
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

    later_grant = WalletGrant.objects.create(
        customer=customer,
        source_reference="later-grant-111204",
        amount=50,
        offering_scope=[],
        created_at=LATER_AT,
    )
    WalletLedgerEntry.objects.create(
        customer=customer,
        grant=later_grant,
        amount=50,
        created_at=LATER_AT,
    )
    later_allocation = WalletAllocation.objects.create(
        grant=later_grant,
        attempt_reference="later-attempt-111204",
        amount=25,
        status="spent",
        created_at=LATER_SPEND_AT,
    )
    WalletLedgerEntry.objects.create(
        customer=customer,
        grant=later_grant,
        allocation=later_allocation,
        amount=-25,
        created_at=LATER_SPEND_AT,
    )

    client = Client()
    client.force_login(manager)

    def totals(start, end):
        params = {"start": start, "end": end}
        receipts = client.get(
            reverse("external_stars_report"), params, secure=True
        )
        settled = client.get(
            reverse("settled_value_report"), params, secure=True
        )
        credit = client.get(
            reverse("wallet_credit_report"), params, secure=True
        )
        assert receipts.status_code == 200
        assert settled.status_code == 200
        assert credit.status_code == 200
        receipts_html = receipts.content.decode()
        settled_html = settled.content.decode()
        credit_html = credit.content.decode()

        def value(html, element_id):
            match = re.search(
                rf'<dd id="{element_id}">(-?\d+)</dd>', html
            )
            assert match is not None, element_id
            return int(match.group(1))

        return {
            "receipts": value(receipts_html, "net-stars"),
            "settled": value(settled_html, "net-settled"),
            "deposit": value(settled_html, "purpose-deposit-net"),
            "credit": value(credit_html, "outstanding-credit"),
            "credit_html": credit_html,
        }

    first = totals("1404/08/01", "1404/08/01")
    assert (first["receipts"], first["settled"], first["credit"]) == (
        100,
        0,
        100,
    )
    second = totals("1404/08/01", "1404/08/02")
    assert (second["receipts"], second["settled"], second["credit"]) == (
        425,
        425,
        0,
    )
    full = totals("1404/08/01", "1404/08/03")
    assert (
        full["receipts"],
        full["settled"],
        full["deposit"],
        full["credit"],
    ) == (100, 0, 0, 100)
    extended = totals("1404/08/01", "1404/08/05")
    assert extended["credit"] == 125

    reopened_first = totals("1404/08/01", "1404/08/01")
    assert reopened_first["credit"] == 100
    reopened_second = totals("1404/08/01", "1404/08/02")
    assert reopened_second["credit"] == 0
    reopened_full = totals("1404/08/01", "1404/08/03")
    assert reopened_full["credit"] == 100

    dashboard = client.get("/admin/", secure=True)
    assert dashboard.status_code == 200
    assert reverse("wallet_credit_report") in dashboard.content.decode()
    invalid = client.get(
        reverse("wallet_credit_report"),
        {"start": "1404/08/04", "end": "1404/08/03"},
        secure=True,
    )
    assert invalid.status_code == 400
    assert 'id="outstanding-credit"' not in invalid.content.decode()
    assert (
        client.post(
            reverse("wallet_credit_report"),
            {"outstanding_credit": "9999"},
            secure=True,
        ).status_code
        == 405
    )
    anonymous = Client()
    denied = anonymous.get(reverse("wallet_credit_report"), secure=True)
    assert denied.status_code == 302
    assert "/admin/login/" in denied["Location"]
