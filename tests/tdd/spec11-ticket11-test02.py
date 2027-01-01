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
from orders.models import Order  # noqa: E402
from payments.models import (  # noqa: E402
    PaymentAttempt,
    PaymentObligation,
    PaymentReceipt,
)
from quotes.models import Quote  # noqa: E402
from revisions.models import Revision  # noqa: E402
from wallet.models import (  # noqa: E402
    WalletAllocation,
    WalletGrant,
    WalletLedgerEntry,
)

AT = datetime.datetime(2025, 10, 24, 12, 0, tzinfo=datetime.UTC)


@pytest.mark.django_db
def test_settled_value_includes_wallet_final_payment_and_paid_revision_only():
    manager = get_user_model().objects.create_user(
        username="settled-manager-111102",
        password="unused-password",
        is_staff=True,
        is_superuser=True,
    )
    customer = Customer.objects.create(
        telegram_id=111102, display_name="Settled Customer 111102"
    )
    order = Order.objects.create(
        customer=customer,
        reference="settled-final-111102",
        title="Final Payment",
        researcher_name="Researcher",
        state="paid_awaiting_delivery",
        offering="thesis",
        version=1,
        intake_completed=True,
    )
    quote = Quote.objects.create(
        order=order, option="rush", total=850, duration=3
    )
    PaymentObligation.objects.create(
        quote=quote, kind="deposit", amount=425, status="paid"
    )
    final_obligation = PaymentObligation.objects.create(
        quote=quote, kind="final_payment", amount=425, status="paid"
    )

    final_grant = WalletGrant.objects.create(
        customer=customer,
        source_reference="final-grant-111102",
        amount=425,
        offering_scope=[],
    )
    WalletLedgerEntry.objects.create(
        customer=customer, grant=final_grant, amount=425, created_at=AT
    )
    final_attempt = PaymentAttempt.objects.create(
        customer=customer,
        purpose="final_payment",
        obligation=final_obligation,
        reference="final-attempt-111102",
        amount_due=425,
        credit_applied=425,
        external_amount=0,
        currency="XTR",
        status="settled",
        expires_at=AT + datetime.timedelta(minutes=30),
    )
    final_allocation = WalletAllocation.objects.create(
        grant=final_grant,
        attempt_reference=final_attempt.reference,
        amount=425,
        status="spent",
    )
    spend_entry = WalletLedgerEntry.objects.create(
        customer=customer,
        grant=final_grant,
        allocation=final_allocation,
        amount=-425,
        created_at=AT,
    )

    revision_order = Order.objects.create(
        customer=customer,
        reference="settled-revision-111102",
        title="Revision fee",
        researcher_name="Researcher",
        state="delivered",
        offering="thesis",
        version=1,
        intake_completed=True,
    )
    revision = Revision.objects.create(
        order=revision_order,
        reference="settled-rev-111102",
        fee=100,
        status="awaiting_confirmation",
        fee_settled_at=AT,
        version=1,
        submitted_at=AT,
        eligibility="paid",
        request_text="Paid revision",
    )
    revision_attempt = PaymentAttempt.objects.create(
        customer=customer,
        purpose="revision_fee",
        revision=revision,
        reference="rev-attempt-111102",
        invoice_payload="rev-payload-111102",
        amount_due=100,
        credit_applied=0,
        external_amount=100,
        currency="XTR",
        status="settled",
        approved_at=AT,
        expires_at=AT + datetime.timedelta(minutes=30),
    )
    revision_receipt = PaymentReceipt.objects.create(
        customer=customer,
        attempt=revision_attempt,
        purpose="revision_fee",
        currency="XTR",
        amount=100,
        credit_applied=0,
        invoice_payload="rev-payload-111102",
        telegram_payment_charge_id="rev-charge-111102",
        provider_payment_charge_id="",
        evidence={},
        created_at=AT,
    )

    unpaid_revision_order = Order.objects.create(
        customer=customer,
        reference="unpaid-revision-111102",
        title="Unpaid Revision",
        researcher_name="Researcher",
        state="delivered",
        offering="thesis",
        version=1,
        intake_completed=True,
    )
    unpaid_revision = Revision.objects.create(
        order=unpaid_revision_order,
        reference="unpaid-rev-111102",
        fee=100,
        status="awaiting_fee",
        fee_settled_at=None,
        version=1,
        submitted_at=AT,
        eligibility="paid",
        request_text="Unpaid revision",
    )
    PaymentAttempt.objects.create(
        customer=customer,
        purpose="revision_fee",
        revision=unpaid_revision,
        reference="unpaid-rev-attempt-111102",
        invoice_payload="unpaid-rev-payload-111102",
        amount_due=100,
        credit_applied=0,
        external_amount=100,
        currency="XTR",
        status="active",
        approved_at=AT,
        approval_identity="query:unpaid-111102",
        approval_evidence={},
        approval_delivery="pending",
        expires_at=AT + datetime.timedelta(minutes=30),
    )

    reserved_grant = WalletGrant.objects.create(
        customer=customer,
        source_reference="reserved-grant-111102",
        amount=50,
        offering_scope=[],
    )
    WalletLedgerEntry.objects.create(
        customer=customer, grant=reserved_grant, amount=50, created_at=AT
    )
    WalletAllocation.objects.create(
        grant=reserved_grant,
        attempt_reference="reserved-attempt-111102",
        amount=50,
        status="allocated",
    )

    other_customer = Customer.objects.create(
        telegram_id=111112, display_name="Approval Customer 111112"
    )
    approval_order = Order.objects.create(
        customer=other_customer,
        reference="approval-order-111102",
        title="Approval",
        researcher_name="Researcher",
        state="awaiting_deposit",
        offering="thesis",
        version=1,
        intake_completed=True,
    )
    approval_quote = Quote.objects.create(
        order=approval_order, option="standard", total=850, duration=7
    )
    approval_obligation = PaymentObligation.objects.create(
        quote=approval_quote, kind="deposit", amount=425, status="unpaid"
    )
    PaymentAttempt.objects.create(
        customer=other_customer,
        purpose="deposit",
        obligation=approval_obligation,
        reference="approval-attempt-111102",
        invoice_payload="approval-payload-111102",
        amount_due=425,
        credit_applied=0,
        external_amount=425,
        currency="XTR",
        status="active",
        approved_at=AT,
        approval_identity="query:approval-111102",
        approval_evidence={},
        approval_delivery="pending",
        expires_at=AT + datetime.timedelta(minutes=30),
    )

    client = Client()
    client.force_login(manager)
    page = client.get(
        reverse("settled_value_report"),
        {"start": "1404/08/02", "end": "1404/08/02"},
        secure=True,
    )
    assert page.status_code == 200
    html = page.content.decode()
    assert re.search(r'<dd id="net-settled">525</dd>', html)
    assert re.search(r'<dd id="purpose-deposit-net">0</dd>', html)
    assert re.search(r'<dd id="purpose-final_payment-net">425</dd>', html)
    assert re.search(
        r'<dd id="source-final_payment-wallet-net">425</dd>', html
    )
    assert re.search(
        r'<dd id="source-final_payment-external-net">0</dd>', html
    )
    assert re.search(r'<dd id="purpose-revision_fee-net">100</dd>', html)
    assert re.search(
        r'<dd id="source-revision_fee-wallet-net">0</dd>', html
    )
    assert re.search(
        r'<dd id="source-revision_fee-external-net">100</dd>', html
    )
    assert len(re.findall(r'<li data-purpose="', html)) == 2
    assert (
        reverse(
            "admin:wallet_walletledgerentry_change", args=[spend_entry.pk]
        )
        in html
    )
    assert (
        reverse(
            "admin:payments_paymentreceipt_change", args=[revision_receipt.pk]
        )
        in html
    )
