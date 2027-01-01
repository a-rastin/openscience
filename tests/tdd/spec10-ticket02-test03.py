import datetime
import os
import re

import pytest

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "openscience.test_settings")

import django

django.setup()

from rest_framework.test import APIRequestFactory  # noqa: E402

from access.membership import ChannelMembershipRequired  # noqa: E402
from access.models import Customer  # noqa: E402
from access.views import UpdateView  # noqa: E402
from orders.models import DeliverySend, FileReference, Order  # noqa: E402
from outbox import clock  # noqa: E402
from payments.models import (  # noqa: E402
    PaymentAttempt,
    PaymentObligation,
    PaymentReceipt,
)
from quotes.models import Quote  # noqa: E402
from revisions.models import Revision  # noqa: E402

FIRST_SEND_AT = datetime.datetime(2026, 8, 1, 8, 30, tzinfo=datetime.UTC)
SUBMITTED_AT = datetime.datetime(2026, 10, 1, 12, 0, tzinfo=datetime.UTC)
PERSIAN = re.compile(r"[\u0600-\u06FF]")


def make_customer(telegram_id):
    return Customer.objects.create(
        telegram_id=telegram_id, display_name=f"مشتری {telegram_id}"
    )


def make_delivered_order(customer, reference):
    order = Order.objects.create(
        customer=customer,
        reference=reference,
        title="پایان‌نامه",
        researcher_name="پژوهشگر",
        offering="paper",
        state="delivered",
        intake_completed=True,
        version=2,
    )
    quote = Quote.objects.create(
        order=order, option="standard", total=400, duration=4
    )
    PaymentObligation.objects.create(
        quote=quote, kind="deposit", amount=200, status="paid"
    )
    PaymentObligation.objects.create(
        quote=quote, kind="final_payment", amount=200, status="paid"
    )
    archive = FileReference.objects.create(
        order=order,
        reference=f"archive-{reference}",
        purpose="archive",
        available=True,
        version=order.version,
    )
    DeliverySend.objects.create(
        order=order,
        file_reference=archive,
        version=order.version,
        recipient_telegram_id=customer.telegram_id,
        message_id=603,
        sent_at=FIRST_SEND_AT,
    )
    return order


def post_update(factory, sender_id, body, retry_key=None):
    view = UpdateView.as_view()
    headers = {}
    if retry_key:
        headers["HTTP_IDEMPOTENCY_KEY"] = retry_key
    request = factory.post(
        "/private/v1/updates/",
        data={
            "display_name": f"مشتری {sender_id}",
            "chat_type": "private",
            **body,
        },
        format="json",
        HTTP_AUTHORIZATION=f"Bearer {os.environ['BOT_API_TOKEN']}",
        HTTP_X_TELEGRAM_SENDER_ID=str(sender_id),
        **headers,
    )
    return view(request)


@pytest.mark.django_db
def test_revision_fee_stays_due_until_settlement_and_survives_membership_lapse(
    settings, tmp_path, monkeypatch
):
    settings.PRIVATE_DOCUMENT_ROOT = tmp_path / "private-documents"
    membership_state = {"member": True}

    def membership_check(_telegram_id):
        if not membership_state["member"]:
            raise ChannelMembershipRequired("https://t.me/channel")

    monkeypatch.setattr(
        "access.views.require_channel_membership", membership_check
    )
    monkeypatch.setattr(clock, "now", lambda: SUBMITTED_AT)
    monkeypatch.setattr(
        "payments.services.clock_now", lambda: SUBMITTED_AT
    )
    customer = make_customer(101204)
    factory = APIRequestFactory()
    order = make_delivered_order(customer, "revision-fee-settlement-101204")

    submitted = post_update(
        factory,
        customer.telegram_id,
        {
            "kind": "callback",
            "text": "revision:submit:revision-fee-settlement-101204",
            "revision_text": "اصلاحیه پرداختی",
        },
        "spec10-t02-settlement-submit",
    )
    assert submitted.status_code == 200, submitted.data
    revision = Revision.objects.get(order=order)
    assert revision.fee == 350
    assert revision.status == "awaiting_fee"

    checkout = post_update(
        factory,
        customer.telegram_id,
        {
            "kind": "callback",
            "text": f"pay:revision_fee:{revision.reference}",
        },
    )
    assert checkout.status_code == 200, checkout.data
    payload = checkout.data["invoice"]["payload"]
    attempt = PaymentAttempt.objects.get(
        reference=checkout.data["attempt"]["reference"]
    )
    revision.refresh_from_db()
    assert revision.status == "awaiting_fee"
    assert revision.fee_settled_at is None
    assert not PaymentReceipt.objects.filter(attempt=attempt).exists()

    wrong_amount = post_update(
        factory,
        customer.telegram_id,
        {
            "kind": "pre_checkout_query",
            "id": "pre-revision-wrong-101204",
            "currency": "XTR",
            "total_amount": 349,
            "invoice_payload": payload,
        },
    )
    assert wrong_amount.status_code == 200
    assert wrong_amount.data == {
        "ok": False,
        "reason": "amount_mismatch",
    }
    attempt.refresh_from_db()
    revision.refresh_from_db()
    assert attempt.status == "active"
    assert attempt.approved_at is None
    assert revision.status == "awaiting_fee"
    assert revision.fee_settled_at is None

    approved = post_update(
        factory,
        customer.telegram_id,
        {
            "kind": "pre_checkout_query",
            "id": "pre-revision-101204",
            "currency": "XTR",
            "total_amount": 350,
            "invoice_payload": payload,
        },
    )
    assert approved.status_code == 200
    assert approved.data == {"ok": True}
    attempt.refresh_from_db()
    revision.refresh_from_db()
    order.refresh_from_db()
    assert attempt.status == "active"
    assert attempt.approved_at is not None
    assert attempt.status == "active"
    assert revision.status == "awaiting_fee"
    assert revision.fee_settled_at is None
    assert not PaymentReceipt.objects.filter(attempt=attempt).exists()
    assert order.revision_confirmed_at is None
    assert order.revision_due_at is None

    membership_state["member"] = False
    settled = post_update(
        factory,
        customer.telegram_id,
        {
            "kind": "successful_payment",
            "currency": "XTR",
            "total_amount": 350,
            "invoice_payload": payload,
            "telegram_payment_charge_id": "charge-revision-101204",
            "provider_payment_charge_id": "provider-revision-101204",
        },
        "spec10-t02-settlement-success",
    )
    assert settled.status_code == 200, settled.data
    assert settled.data["view"] == "revision_fee"
    assert PERSIAN.search(settled.data["message"])
    assert settled.data["revision"]["status"] == "awaiting_confirmation"
    assert settled.data["revision"]["reference"] == revision.reference
    assert settled.data["revision"]["order_reference"] == order.reference
    revision.refresh_from_db()
    attempt.refresh_from_db()
    order.refresh_from_db()
    assert revision.status == "awaiting_confirmation"
    assert revision.fee_settled_at == SUBMITTED_AT
    assert attempt.status == "settled"
    receipt = PaymentReceipt.objects.get(attempt=attempt)
    assert receipt.purpose == "revision_fee"
    assert receipt.amount == 350
    assert receipt.credit_applied == 0
    assert receipt.obligation_id is None
    assert receipt.telegram_payment_charge_id == "charge-revision-101204"
    assert order.state == "delivered"
    assert order.revision_confirmed_at is None
    assert order.revision_due_at is None

    blocked_history = post_update(
        factory,
        customer.telegram_id,
        {"kind": "callback", "text": "view:order_history"},
    )
    assert blocked_history.status_code == 403
    assert blocked_history.data["reason"] == "channel_membership_required"

    membership_state["member"] = True
    history = post_update(
        factory,
        customer.telegram_id,
        {"kind": "callback", "text": "view:order_history"},
    )
    assert history.status_code == 200
    assert "در انتظار تأیید مدیر" in history.data["message"]
    assert revision.reference in history.data["message"]
    assert not any(
        button["action"].startswith("pay:revision_fee:")
        for button in history.data.get("buttons", [])
    )
    detail = post_update(
        factory,
        customer.telegram_id,
        {"kind": "callback", "text": f"order:{order.reference}"},
    )
    assert detail.status_code == 200
    assert "در انتظار تأیید مدیر" in detail.data["message"]
    assert not any(
        button["action"].startswith("pay:revision_fee:")
        for button in detail.data.get("buttons", [])
    )
