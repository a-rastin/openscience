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
from outbox.models import OutboxWork, RefundPortion  # noqa: E402
from payments.models import PaymentAttempt, PaymentReceipt  # noqa: E402
from wallet.models import (  # noqa: E402
    WalletAllocation,
    WalletGrant,
    WalletLedgerEntry,
)

AT = datetime.datetime(2025, 10, 28, 12, 0, tzinfo=datetime.UTC)


@pytest.mark.django_db
def test_settled_value_subtotals_link_and_reconcile_signed_entries():
    manager = get_user_model().objects.create_user(
        username="settled-manager-111104",
        password="unused-password",
        is_staff=True,
        is_superuser=True,
    )
    customer = Customer.objects.create(
        telegram_id=111104, display_name="Links Customer 111104"
    )

    deposit_grant = WalletGrant.objects.create(
        customer=customer,
        source_reference="links-grant-111104",
        amount=100,
        offering_scope=[],
    )
    WalletLedgerEntry.objects.create(
        customer=customer, grant=deposit_grant, amount=100, created_at=AT
    )
    deposit_wallet_attempt = PaymentAttempt.objects.create(
        customer=customer,
        purpose="deposit",
        reference="links-deposit-wallet-111104",
        amount_due=425,
        credit_applied=100,
        external_amount=325,
        currency="XTR",
        status="settled",
        expires_at=AT + datetime.timedelta(minutes=30),
    )
    deposit_allocation = WalletAllocation.objects.create(
        grant=deposit_grant,
        attempt_reference=deposit_wallet_attempt.reference,
        amount=100,
        status="spent",
    )
    WalletLedgerEntry.objects.create(
        customer=customer,
        grant=deposit_grant,
        allocation=deposit_allocation,
        amount=-100,
        created_at=AT,
    )
    WalletLedgerEntry.objects.create(
        customer=customer,
        grant=deposit_grant,
        allocation=deposit_allocation,
        amount=100,
        created_at=AT,
    )

    deposit_attempt = PaymentAttempt.objects.create(
        customer=customer,
        purpose="deposit",
        reference="links-deposit-external-111104",
        invoice_payload="links-deposit-payload-111104",
        amount_due=425,
        credit_applied=100,
        external_amount=325,
        currency="XTR",
        status="settled",
        expires_at=AT + datetime.timedelta(minutes=30),
    )
    deposit_receipt = PaymentReceipt.objects.create(
        customer=customer,
        attempt=deposit_attempt,
        purpose="deposit",
        currency="XTR",
        amount=325,
        credit_applied=100,
        invoice_payload="links-deposit-payload-111104",
        telegram_payment_charge_id="links-deposit-charge-111104",
        provider_payment_charge_id="",
        evidence={},
        created_at=AT,
    )
    work = OutboxWork.objects.create(
        work_type="refund",
        status="completed",
        effect_key="links-refund-111104",
        target_version=1,
        payload={},
        completed_at=AT,
    )
    refund_portion = RefundPortion.objects.create(
        work=work,
        portion_key="links-external-portion-111104",
        status="completed",
        payment_receipt=deposit_receipt,
        amount=325,
    )
    with connection.cursor() as cursor:
        cursor.execute(
            "UPDATE outbox_refundportion SET updated_at = %s WHERE id = %s",
            [AT, refund_portion.pk],
        )

    final_grant = WalletGrant.objects.create(
        customer=customer,
        source_reference="links-final-grant-111104",
        amount=425,
        offering_scope=[],
    )
    WalletLedgerEntry.objects.create(
        customer=customer, grant=final_grant, amount=425, created_at=AT
    )
    final_attempt = PaymentAttempt.objects.create(
        customer=customer,
        purpose="final_payment",
        reference="links-final-attempt-111104",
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
    WalletLedgerEntry.objects.create(
        customer=customer,
        grant=final_grant,
        allocation=final_allocation,
        amount=-425,
        created_at=AT,
    )

    revision_attempt = PaymentAttempt.objects.create(
        customer=customer,
        purpose="revision_fee",
        reference="links-revision-attempt-111104",
        invoice_payload="links-revision-payload-111104",
        amount_due=100,
        credit_applied=0,
        external_amount=100,
        currency="XTR",
        status="settled",
        expires_at=AT + datetime.timedelta(minutes=30),
    )
    revision_receipt = PaymentReceipt.objects.create(
        customer=customer,
        attempt=revision_attempt,
        purpose="revision_fee",
        currency="XTR",
        amount=100,
        credit_applied=0,
        invoice_payload="links-revision-payload-111104",
        telegram_payment_charge_id="links-revision-charge-111104",
        provider_payment_charge_id="",
        evidence={},
        created_at=AT,
    )

    client = Client()
    client.force_login(manager)
    page = client.get(
        reverse("settled_value_report"),
        {"start": "1404/08/06", "end": "1404/08/06"},
        secure=True,
    )
    assert page.status_code == 200
    html = page.content.decode()

    entries = [
        {
            "purpose": purpose,
            "source": source,
            "kind": kind,
            "stars": int(stars),
            "href": href,
        }
        for purpose, source, kind, stars, href in re.findall(
            r'<li data-purpose="([^"]+)" data-source="([^"]+)" '
            r'data-kind="([^"]+)" data-stars="(-?\d+)">\s*'
            r'<a href="([^"]+)"',
            html,
        )
    ]
    assert len(entries) == 6
    assert {entry["kind"] for entry in entries} == {"settlement", "reversal"}

    totals = {
        ("deposit", "wallet"): 0,
        ("deposit", "external"): 0,
        ("final_payment", "wallet"): 425,
        ("final_payment", "external"): 0,
        ("revision_fee", "wallet"): 0,
        ("revision_fee", "external"): 100,
    }
    for purpose, source in totals:
        signed = sum(
            entry["stars"]
            for entry in entries
            if entry["purpose"] == purpose and entry["source"] == source
        )
        assert re.search(
            rf'<dd id="source-{purpose}-{source}-net">({signed})</dd>',
            html,
        )
    for purpose in ("deposit", "final_payment", "revision_fee"):
        signed = sum(
            entry["stars"] for entry in entries if entry["purpose"] == purpose
        )
        assert re.search(
            rf'<dd id="purpose-{purpose}-net">({signed})</dd>', html
        )
    assert re.search(r'<dd id="net-settled">525</dd>', html)
    assert sum(entry["stars"] for entry in entries) == 525

    def assert_subtotal_links(dd_id, target_id):
        match = re.search(
            rf'<dt><a href="(#[^"]+)"[^>]*>[^<]*</a></dt>\s*'
            rf'<dd id="{dd_id}">-?\d+</dd>',
            html,
        )
        assert match is not None, dd_id
        assert match.group(1) == f"#{target_id}"
        assert f'id="{target_id}"' in html

    assert_subtotal_links("net-settled", "settled-entries")
    for purpose in ("deposit", "final_payment", "revision_fee"):
        assert_subtotal_links(
            f"purpose-{purpose}-net", f"purpose-{purpose}-entries"
        )
        for source in ("wallet", "external"):
            assert_subtotal_links(
                f"source-{purpose}-{source}-net",
                f"entries-{purpose}-{source}",
            )

    for entry in entries:
        detail = client.get(entry["href"], secure=True)
        assert detail.status_code == 200
    assert (
        reverse(
            "admin:outbox_refundportion_change", args=[refund_portion.pk]
        )
        in html
    )
    assert (
        reverse(
            "admin:payments_paymentreceipt_change", args=[revision_receipt.pk]
        )
        in html
    )
