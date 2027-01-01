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
from outbox.telegram import TelegramError  # noqa: E402
from outbox.worker import process_outbox_work  # noqa: E402
from payments.models import PaymentObligation  # noqa: E402
from payments.services import (  # noqa: E402
    handle_precheckout,
    handle_successful_payment,
    start_deposit,
)
from quotes.models import Quote  # noqa: E402
from wallet.models import WalletLedgerEntry  # noqa: E402
from wallet.services import grant_credit  # noqa: E402

SETTLEMENT_AT = datetime.datetime(2025, 10, 25, 12, 0, tzinfo=datetime.UTC)
REVERSAL_AT = datetime.datetime(2025, 10, 26, 12, 0, tzinfo=datetime.UTC)
EXTERNAL_AT = datetime.datetime(2025, 10, 27, 12, 0, tzinfo=datetime.UTC)


class FailingTelegram:
    def refund_stars(self, user_id, telegram_payment_charge_id):
        raise TelegramError(
            "telegram server error",
            status_code=500,
            reason="telegram_server_error",
        )


class SuccessTelegram:
    def refund_stars(self, user_id, telegram_payment_charge_id):
        return True


@pytest.mark.django_db
def test_completed_reversals_reduce_original_purpose_and_source_period(
    monkeypatch,
):
    monkeypatch.setattr(clock, "now", lambda: REVERSAL_AT)
    manager = get_user_model().objects.create_user(
        username="settled-manager-111103",
        password="unused-password",
        is_staff=True,
        is_superuser=True,
    )
    customer = Customer.objects.create(
        telegram_id=111103, display_name="Reversal Customer 111103"
    )
    order = Order.objects.create(
        customer=customer,
        reference="settled-reversal-111103",
        title="Reversal",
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
        source_reference="reversal-grant-111103",
        offering_scope=[],
    )
    checkout = start_deposit(customer, order.reference)
    payload = checkout["invoice"]["payload"]
    assert handle_precheckout(
        customer,
        {
            "id": "pre-111103",
            "invoice_payload": payload,
            "currency": "XTR",
            "total_amount": 325,
            "from": {"id": 111103},
        },
    ) == {"ok": True}
    handle_successful_payment(
        customer,
        {
            "telegram_payment_charge_id": "deposit-charge-111103",
            "invoice_payload": payload,
            "currency": "XTR",
            "total_amount": 325,
            "from": {"id": 111103},
        },
    )
    with connection.cursor() as cursor:
        cursor.execute(
            "UPDATE payments_paymentreceipt SET created_at = %s WHERE customer_id = %s",
            [SETTLEMENT_AT, customer.pk],
        )
        cursor.execute(
            "UPDATE wallet_walletledgerentry SET created_at = %s WHERE customer_id = %s",
            [SETTLEMENT_AT, customer.pk],
        )
    decline_order(
        order.pk,
        reviewed_version=1,
        actor=manager,
        correlation_key="decline-report-111103",
        reason="Declined for reporting test",
    )
    work = OutboxWork.objects.get(
        work_type="refund", payload__order_reference=order.reference
    )

    process_outbox_work(work.pk, telegram=FailingTelegram(), now=REVERSAL_AT)
    wallet_portion = RefundPortion.objects.get(
        work=work, wallet_allocation__isnull=False
    )
    external_portion = RefundPortion.objects.get(
        work=work, wallet_allocation__isnull=True
    )
    assert wallet_portion.status == "completed"
    assert external_portion.status != "completed"
    reversal = WalletLedgerEntry.objects.get(
        customer=customer,
        allocation__isnull=False,
        amount__gt=0,
    )
    with connection.cursor() as cursor:
        cursor.execute(
            "UPDATE wallet_walletledgerentry SET created_at = %s WHERE id = %s",
            [REVERSAL_AT, reversal.pk],
        )
        cursor.execute(
            "UPDATE outbox_refundportion SET updated_at = %s WHERE id = %s",
            [REVERSAL_AT, wallet_portion.pk],
        )

    client = Client()
    client.force_login(manager)

    def get_values(start, end):
        page = client.get(
            reverse("settled_value_report"),
            {"start": start, "end": end},
            secure=True,
        )
        assert page.status_code == 200
        return page.content.decode()

    settlement = get_values("1404/08/03", "1404/08/03")
    assert re.search(r'<dd id="purpose-deposit-net">425</dd>', settlement)
    assert re.search(
        r'<dd id="source-deposit-wallet-net">100</dd>', settlement
    )
    assert re.search(
        r'<dd id="source-deposit-external-net">325</dd>', settlement
    )

    while_external_pending = get_values("1404/08/03", "1404/08/04")
    assert re.search(
        r'<dd id="purpose-deposit-net">325</dd>', while_external_pending
    )
    assert re.search(
        r'<dd id="source-deposit-wallet-net">0</dd>', while_external_pending
    )
    assert re.search(
        r'<dd id="source-deposit-external-net">325</dd>',
        while_external_pending,
    )

    reversal_day = get_values("1404/08/04", "1404/08/04")
    assert re.search(r'<dd id="purpose-deposit-net">-100</dd>', reversal_day)
    assert re.search(
        r'<dd id="source-deposit-wallet-net">-100</dd>', reversal_day
    )
    assert re.search(
        r'<dd id="source-deposit-external-net">0</dd>', reversal_day
    )

    process_outbox_work(work.pk, telegram=SuccessTelegram(), now=EXTERNAL_AT)
    external_portion.refresh_from_db()
    assert external_portion.status == "completed"
    with connection.cursor() as cursor:
        cursor.execute(
            "UPDATE outbox_refundportion SET updated_at = %s WHERE id = %s",
            [EXTERNAL_AT, external_portion.pk],
        )

    external_day = get_values("1404/08/05", "1404/08/05")
    assert re.search(r'<dd id="purpose-deposit-net">-325</dd>', external_day)
    assert re.search(
        r'<dd id="source-deposit-wallet-net">0</dd>', external_day
    )
    assert re.search(
        r'<dd id="source-deposit-external-net">-325</dd>', external_day
    )

    combined = get_values("1404/08/03", "1404/08/05")
    assert re.search(r'<dd id="net-settled">0</dd>', combined)
    assert re.search(r'<dd id="purpose-deposit-net">0</dd>', combined)
    assert re.search(
        r'<dd id="source-deposit-wallet-net">0</dd>', combined
    )
    assert re.search(
        r'<dd id="source-deposit-external-net">0</dd>', combined
    )
