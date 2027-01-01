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
from outbox.refunds import record_refund_evidence  # noqa: E402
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

REVERSAL_AT = datetime.datetime(2025, 10, 29, 12, 0, tzinfo=datetime.UTC)
LATER_AT = datetime.datetime(2025, 10, 30, 12, 0, tzinfo=datetime.UTC)


class SuccessTelegram:
    def refund_stars(self, user_id, telegram_payment_charge_id):
        return True


@pytest.mark.django_db
def test_repeated_refund_confirmation_keeps_totals_once_and_report_is_read_only(
    monkeypatch,
):
    monkeypatch.setattr(clock, "now", lambda: REVERSAL_AT)
    manager = get_user_model().objects.create_user(
        username="settled-manager-111105",
        password="unused-password",
        is_staff=True,
        is_superuser=True,
    )
    customer = Customer.objects.create(
        telegram_id=111105, display_name="Idempotent Customer 111105"
    )
    order = Order.objects.create(
        customer=customer,
        reference="settled-idempotent-111105",
        title="Idempotent",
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
        source_reference="idempotent-grant-111105",
        offering_scope=[],
    )
    checkout = start_deposit(customer, order.reference)
    payload = checkout["invoice"]["payload"]
    assert handle_precheckout(
        customer,
        {
            "id": "pre-111105",
            "invoice_payload": payload,
            "currency": "XTR",
            "total_amount": 325,
            "from": {"id": 111105},
        },
    ) == {"ok": True}
    handle_successful_payment(
        customer,
        {
            "telegram_payment_charge_id": "deposit-charge-111105",
            "invoice_payload": payload,
            "currency": "XTR",
            "total_amount": 325,
            "from": {"id": 111105},
        },
    )
    with connection.cursor() as cursor:
        cursor.execute(
            "UPDATE payments_paymentreceipt SET created_at = %s WHERE customer_id = %s",
            [REVERSAL_AT, customer.pk],
        )
        cursor.execute(
            "UPDATE wallet_walletledgerentry SET created_at = %s WHERE customer_id = %s",
            [REVERSAL_AT, customer.pk],
        )
    decline_order(
        order.pk,
        reviewed_version=1,
        actor=manager,
        correlation_key="decline-report-111105",
        reason="Declined for idempotent test",
    )
    work = OutboxWork.objects.get(
        work_type="refund", payload__order_reference=order.reference
    )
    processed = process_outbox_work(
        work.pk, telegram=SuccessTelegram(), now=REVERSAL_AT
    )
    assert processed.status == "completed"
    reversal = WalletLedgerEntry.objects.get(
        customer=customer,
        allocation__isnull=False,
        amount__gt=0,
    )
    portions = list(RefundPortion.objects.filter(work=work))
    assert {portion.status for portion in portions} == {"completed"}
    with connection.cursor() as cursor:
        cursor.execute(
            "UPDATE wallet_walletledgerentry SET created_at = %s WHERE id = %s",
            [REVERSAL_AT, reversal.pk],
        )
        cursor.execute(
            "UPDATE outbox_refundportion SET updated_at = %s WHERE work_id = %s",
            [REVERSAL_AT, work.pk],
        )

    client = Client()
    client.force_login(manager)

    def get_report(start, end):
        return client.get(
            reverse("settled_value_report"),
            {"start": start, "end": end},
            secure=True,
        )

    before = get_report("1404/08/07", "1404/08/07")
    assert before.status_code == 200
    html = before.content.decode()
    assert re.search(r'<dd id="net-settled">0</dd>', html)
    entry_count = len(re.findall(r'<li data-purpose="', html))
    assert entry_count == 4

    monkeypatch.setattr(clock, "now", lambda: LATER_AT)
    for portion in portions:
        repeated = record_refund_evidence(
            work.pk,
            portion_key=portion.portion_key,
            outcome="completed",
            evidence={"state": "repeated_confirmation"},
        )
        assert repeated.status == "completed"

    after = get_report("1404/08/07", "1404/08/07")
    assert after.status_code == 200
    after_html = after.content.decode()
    assert re.search(r'<dd id="net-settled">0</dd>', after_html)
    assert len(re.findall(r'<li data-purpose="', after_html)) == entry_count
    later = get_report("1404/08/08", "1404/08/08")
    assert later.status_code == 200
    later_html = later.content.decode()
    assert re.search(r'<dd id="net-settled">0</dd>', later_html)
    assert len(re.findall(r'<li data-purpose="', later_html)) == 0

    dashboard = client.get("/admin/", secure=True)
    assert dashboard.status_code == 200
    assert reverse("settled_value_report") in dashboard.content.decode()
    invalid = get_report("1404/08/08", "1404/08/07")
    assert invalid.status_code == 400
    assert 'id="net-settled"' not in invalid.content.decode()
    assert client.post(
        reverse("settled_value_report"), secure=True
    ).status_code == 405
    anonymous = Client()
    denied = anonymous.get(reverse("settled_value_report"), secure=True)
    assert denied.status_code == 302
    assert "/admin/login/" in denied["Location"]
