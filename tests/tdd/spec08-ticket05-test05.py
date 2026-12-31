import datetime
import os
from datetime import timedelta

import pytest

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "openscience.test_settings")

import django

django.setup()

from django.contrib.auth import get_user_model  # noqa: E402
from django.test import Client  # noqa: E402

from access.models import Customer  # noqa: E402
from orders.models import Order  # noqa: E402
from orders.services import decline_order  # noqa: E402
from outbox import clock  # noqa: E402
from outbox.models import OutboxWork, RefundPortion  # noqa: E402
from outbox.worker import process_outbox_work  # noqa: E402
from payments.models import PaymentAttempt, PaymentObligation  # noqa: E402
from quotes.models import Quote  # noqa: E402
from wallet.models import (  # noqa: E402
    WalletAllocation,
    WalletGrant,
    WalletLedgerEntry,
)

NOW = datetime.datetime(2027, 1, 1, 13, 0, tzinfo=datetime.UTC)


@pytest.mark.django_db
def test_manager_refund_pages_render_restored_amount_and_ledger_evidence():
    manager = get_user_model().objects.create_user(
        username="manager-980505",
        password="unused-password",
        is_staff=True,
        is_superuser=True,
    )
    customer = Customer.objects.create(
        telegram_id=980505, display_name="Customer 980505"
    )
    order = Order.objects.create(
        customer=customer,
        reference="decline-wallet-page-980505",
        title="Page title",
        state="awaiting_review",
        offering="thesis",
        version=1,
        intake_completed=True,
    )
    quote = Quote.objects.create(
        order=order, option="standard", total=850, duration=21
    )
    obligation = PaymentObligation.objects.create(
        quote=quote, kind="deposit", amount=425, status="paid"
    )
    attempt = PaymentAttempt.objects.create(
        customer=customer,
        purpose="deposit",
        obligation=obligation,
        reference="attempt-page-980505",
        amount_due=425,
        credit_applied=425,
        external_amount=0,
        currency="XTR",
        status="settled",
        expires_at=clock.now() + timedelta(minutes=30),
    )
    grant = WalletGrant.objects.create(
        customer=customer,
        source_reference="discount:page-980505",
        amount=425,
        offering_scope=["thesis"],
    )
    WalletLedgerEntry.objects.create(customer=customer, grant=grant, amount=425)
    allocation = WalletAllocation.objects.create(
        grant=grant,
        attempt_reference=attempt.reference,
        amount=425,
        status="spent",
    )
    WalletLedgerEntry.objects.create(
        customer=customer,
        grant=grant,
        allocation=allocation,
        amount=-425,
    )
    decline_order(
        order.pk,
        reviewed_version=1,
        actor=manager,
        correlation_key="decline-page-980505",
    )
    work = OutboxWork.objects.get(
        work_type="refund", payload__order_reference=order.reference
    )
    process_outbox_work(work.pk, now=NOW)
    reversal = WalletLedgerEntry.objects.get(
        customer=customer, allocation=allocation, amount__gt=0
    )
    assert RefundPortion.objects.get(work=work).evidence["ledger_entry_id"] == reversal.pk

    client = Client()
    client.force_login(manager)
    work_page = client.get(f"/admin/outbox/outboxwork/{work.pk}/change/")
    assert work_page.status_code == 200
    work_html = work_page.content.decode()
    assert "restored" in work_html
    assert "425" in work_html
    assert f"ledger_entry_id={reversal.pk}" in work_html

    order_page = client.get(f"/admin/orders/order/{order.pk}/change/")
    assert order_page.status_code == 200
    order_html = order_page.content.decode()
    assert "restored" in order_html
    assert f"ledger_entry_id={reversal.pk}" in order_html
