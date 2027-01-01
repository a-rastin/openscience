import datetime
import os

import pytest

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "openscience.test_settings")

import django

django.setup()

from django.contrib.auth import get_user_model  # noqa: E402
from django.test import Client  # noqa: E402
from django.urls import reverse  # noqa: E402

from access.models import Customer  # noqa: E402
from audit.models import ManagerAction  # noqa: E402
from orders.models import Order  # noqa: E402
from outbox import clock  # noqa: E402
from payments.models import (  # noqa: E402
    PaymentAttempt,
    PaymentObligation,
    PaymentReceipt,
)
from quotes.models import Quote  # noqa: E402
from wallet.models import (  # noqa: E402
    WalletAllocation,
    WalletGrant,
    WalletLedgerEntry,
)

ACCEPT_AT = datetime.datetime(2027, 1, 1, 10, 0, tzinfo=datetime.UTC)
DEADLINE = "\u06f1\u06f4\u06f0\u06f5/\u06f1\u06f0/\u06f1\u06f4 \u06f1\u06f3:\u06f3\u06f0"


@pytest.mark.django_db
def test_order_decisions_accept_with_deadline_handle_stale_review_and_show_source_matched_refunds(
    monkeypatch,
):
    monkeypatch.setattr(clock, "now", lambda: ACCEPT_AT)
    manager = get_user_model().objects.create_user(
        username="manager-110403",
        password="unused-password",
        is_staff=True,
        is_superuser=True,
    )
    customer = Customer.objects.create(
        telegram_id=110403, display_name="Decision Customer 110403"
    )
    client = Client()
    client.force_login(manager)

    review_order = Order.objects.create(
        customer=customer,
        reference="decision-review-110403",
        title="Original review title 110403",
        researcher_name="Researcher",
        state="awaiting_review",
        offering="thesis_proposal",
        version=1,
        intake_completed=True,
    )
    review_quote = Quote.objects.create(
        order=review_order, option="rush", total=850, duration=3
    )
    PaymentObligation.objects.create(
        quote=review_quote, kind="deposit", amount=425, status="paid"
    )
    PaymentObligation.objects.create(
        quote=review_quote, kind="final_payment", amount=425, status="unpaid"
    )
    review_detail = client.get(
        reverse("admin:orders_order_change", args=[review_order.pk]),
        secure=True,
    )
    assert review_detail.status_code == 200
    accept_url = reverse(
        "admin:orders_order_accept", args=[review_order.pk]
    )
    assert f'href="{accept_url}"' in review_detail.content.decode()

    review_order.title = "Concurrent edited title 110403"
    review_order.version = 2
    review_order.save(update_fields=["title", "version"])
    accept_page = client.get(accept_url, secure=True)
    assert accept_page.status_code == 200
    stale = client.post(
        accept_url,
        {
            "expected_version": "1",
            "correlation_key": "decision-stale-110403",
            "reason": "Review",
        },
        secure=True,
    )
    assert stale.status_code == 409
    stale_html = stale.content.decode()
    assert "Latest version is 2" in stale_html
    assert "Concurrent edited title 110403" in stale_html
    assert 'value="2"' in stale_html
    review_order.refresh_from_db()
    assert review_order.state == "awaiting_review"
    assert review_order.version == 2
    assert not ManagerAction.objects.filter(
        correlation_key="decision-stale-110403"
    ).exists()

    accepted = client.post(
        accept_url,
        {
            "expected_version": "2",
            "correlation_key": "decision-accept-110403",
            "reason": "Reviewed",
        },
        secure=True,
    )
    assert accepted.status_code == 302
    review_order.refresh_from_db()
    assert review_order.state == "accepted"
    assert review_order.version == 3
    assert review_order.accepted_at == ACCEPT_AT
    assert review_order.due_at == ACCEPT_AT + datetime.timedelta(days=3)
    accepted_detail = client.get(
        reverse("admin:orders_order_change", args=[review_order.pk]),
        secure=True,
    )
    accepted_html = accepted_detail.content.decode()
    assert "Delivery deadline" in accepted_html
    assert DEADLINE in accepted_html
    accept_action = ManagerAction.objects.get(
        correlation_key="decision-accept-110403"
    )
    assert accept_action.operation == "accept_order"
    assert accept_action.target_type == "order"
    assert accept_action.target_id == str(review_order.pk)

    decline_order_record = Order.objects.create(
        customer=customer,
        reference="decision-decline-110403",
        title="Decline title 110403",
        researcher_name="Researcher",
        state="awaiting_review",
        offering="thesis",
        version=1,
        intake_completed=True,
    )
    decline_quote = Quote.objects.create(
        order=decline_order_record, option="standard", total=850, duration=21
    )
    deposit = PaymentObligation.objects.create(
        quote=decline_quote, kind="deposit", amount=425, status="paid"
    )
    attempt = PaymentAttempt.objects.create(
        customer=customer,
        purpose="deposit",
        obligation=deposit,
        reference="decision-attempt-110403",
        amount_due=425,
        credit_applied=100,
        external_amount=325,
        status="settled",
        expires_at=ACCEPT_AT + datetime.timedelta(minutes=30),
    )
    receipt = PaymentReceipt.objects.create(
        customer=customer,
        obligation=deposit,
        attempt=attempt,
        purpose="deposit",
        amount=325,
        credit_applied=100,
        invoice_payload="decision-payload-110403",
        telegram_payment_charge_id="decision-charge-110403",
        evidence={},
    )
    grant = WalletGrant.objects.create(
        customer=customer,
        source_reference="discount:decision-110403",
        amount=100,
        offering_scope=["thesis"],
    )
    WalletLedgerEntry.objects.create(customer=customer, grant=grant, amount=100)
    allocation = WalletAllocation.objects.create(
        grant=grant,
        attempt_reference=attempt.reference,
        amount=100,
        status="spent",
    )
    WalletLedgerEntry.objects.create(
        customer=customer,
        grant=grant,
        allocation=allocation,
        amount=-100,
    )
    decline_detail = client.get(
        reverse("admin:orders_order_change", args=[decline_order_record.pk]),
        secure=True,
    )
    decline_url = reverse(
        "admin:orders_order_decline", args=[decline_order_record.pk]
    )
    assert f'href="{decline_url}"' in decline_detail.content.decode()
    decline_page = client.get(decline_url, secure=True)
    assert decline_page.status_code == 200
    declined = client.post(
        decline_url,
        {
            "expected_version": "1",
            "correlation_key": "decision-decline-key-110403",
            "reason": "Declined after review",
        },
        secure=True,
    )
    assert declined.status_code == 302
    decline_order_record.refresh_from_db()
    assert decline_order_record.state == "declined"
    declined_detail = client.get(
        reverse("admin:orders_order_change", args=[decline_order_record.pk]),
        secure=True,
    )
    declined_html = declined_detail.content.decode()
    assert "Refund progress" in declined_html
    assert "425 Stars remaining" in declined_html
    assert f"Wallet allocation #{allocation.pk}" in declined_html
    assert "100 Stars pending" in declined_html
    assert f"Telegram receipt #{receipt.pk}" in declined_html
    assert "325 Stars pending" in declined_html
    assert "decision-charge-110403" in declined_html
    assert "decision-payload-110403" not in declined_html
    decline_action = ManagerAction.objects.get(
        correlation_key="decision-decline-key-110403"
    )
    assert decline_action.operation == "decline_order"
    assert decline_action.target_id == str(decline_order_record.pk)
