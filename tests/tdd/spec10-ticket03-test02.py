import datetime
import os
import re

import pytest

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "openscience.test_settings")

import django

django.setup()

from rest_framework.test import APIRequestFactory  # noqa: E402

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
from revisions.models import Revision, RevisionVersion  # noqa: E402

FIRST_SEND_AT = datetime.datetime(2026, 8, 1, 8, 30, tzinfo=datetime.UTC)
SUBMITTED_AT = datetime.datetime(2026, 10, 1, 12, 0, tzinfo=datetime.UTC)
AMENDED_AT = datetime.datetime(2026, 10, 1, 12, 5, tzinfo=datetime.UTC)
AFTER_PAYMENT_AT = datetime.datetime(2026, 10, 1, 12, 10, tzinfo=datetime.UTC)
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
        message_id=702,
        sent_at=FIRST_SEND_AT,
    )
    return order


def post_update(factory, sender_id, body, retry_key):
    view = UpdateView.as_view()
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
        HTTP_IDEMPOTENCY_KEY=retry_key,
    )
    return view(request)


@pytest.mark.django_db
def test_paid_revision_amendment_preserves_fee_payment_and_settlement(
    settings, tmp_path, monkeypatch
):
    settings.PRIVATE_DOCUMENT_ROOT = tmp_path / "private-documents"
    monkeypatch.setattr(
        "access.views.require_channel_membership", lambda _telegram_id: None
    )
    now = {"value": SUBMITTED_AT}
    monkeypatch.setattr(clock, "now", lambda: now["value"])
    monkeypatch.setattr(
        "payments.services.clock_now", lambda: now["value"]
    )
    customer = make_customer(103002)
    order = make_delivered_order(customer, "revision-paid-amend-103002")
    factory = APIRequestFactory()

    submitted = post_update(
        factory,
        customer.telegram_id,
        {
            "kind": "callback",
            "text": f"revision:submit:{order.reference}",
            "revision_text": "درخواست پرداختی",
        },
        "spec10-03-paid-submit",
    )
    assert submitted.status_code == 200, submitted.data
    assert submitted.data["eligibility"] == "paid"
    assert submitted.data["fee"] == 350
    assert submitted.data["status"] == "awaiting_fee"
    reference = submitted.data["reference"]
    revision = Revision.objects.get(reference=reference)
    original_submitted_at = revision.submitted_at

    checkout = post_update(
        factory,
        customer.telegram_id,
        {"kind": "callback", "text": f"pay:revision_fee:{reference}"},
        "spec10-03-checkout",
    )
    assert checkout.status_code == 200, checkout.data
    attempt_reference = checkout.data["attempt"]["reference"]
    payload = checkout.data["invoice"]["payload"]
    assert PaymentAttempt.objects.filter(revision=revision).count() == 1

    now["value"] = AMENDED_AT
    prompt = post_update(
        factory,
        customer.telegram_id,
        {
            "kind": "callback",
            "text": f"revision:amend:{order.reference}:1",
        },
        "spec10-03-paid-amend-prompt",
    )
    assert prompt.status_code == 200, prompt.data
    assert prompt.data["view"] == "revision_prompt"
    assert PERSIAN.search(prompt.data["message"])

    amended = post_update(
        factory,
        customer.telegram_id,
        {"kind": "message", "text": "ویرایش پیش از پرداخت"},
        "spec10-03-paid-amend-message",
    )
    assert amended.status_code == 200, amended.data
    assert amended.data["version"] == 2
    assert amended.data["reference"] == reference
    assert amended.data["eligibility"] == "paid"
    assert amended.data["fee"] == 350
    assert amended.data["status"] == "awaiting_fee"
    assert amended.data["submitted_at"] == SUBMITTED_AT.isoformat()
    assert amended.data["amended_at"] == AMENDED_AT.isoformat()

    revision.refresh_from_db()
    assert revision.version == 2
    assert revision.submitted_at == original_submitted_at == SUBMITTED_AT
    assert revision.eligibility == "paid"
    assert revision.fee == 350
    assert revision.status == "awaiting_fee"
    assert revision.fee_settled_at is None
    assert revision.request_text == "ویرایش پیش از پرداخت"
    assert PaymentAttempt.objects.filter(revision=revision).count() == 1
    attempt = PaymentAttempt.objects.get(reference=attempt_reference)
    assert attempt.status == "active"
    assert attempt.purpose == "revision_fee"
    assert attempt.amount_due == 350
    resumed = post_update(
        factory,
        customer.telegram_id,
        {"kind": "callback", "text": f"pay:revision_fee:{reference}"},
        "spec10-03-resume",
    )
    assert resumed.status_code == 200
    assert resumed.data["attempt"]["reference"] == attempt_reference
    assert PaymentAttempt.objects.filter(revision=revision).count() == 1

    now["value"] = AMENDED_AT
    approved = post_update(
        factory,
        customer.telegram_id,
        {
            "kind": "pre_checkout_query",
            "id": "pre-revision-amend-103002",
            "currency": "XTR",
            "total_amount": 350,
            "invoice_payload": payload,
        },
        "spec10-03-paid-approve",
    )
    assert approved.status_code == 200
    assert approved.data == {"ok": True}
    settled = post_update(
        factory,
        customer.telegram_id,
        {
            "kind": "successful_payment",
            "currency": "XTR",
            "total_amount": 350,
            "invoice_payload": payload,
            "telegram_payment_charge_id": "charge-revision-amend-103002",
            "provider_payment_charge_id": "provider-revision-amend-103002",
        },
        "spec10-03-paid-settle",
    )
    assert settled.status_code == 200, settled.data
    revision.refresh_from_db()
    attempt.refresh_from_db()
    assert revision.status == "awaiting_confirmation"
    assert revision.version == 2
    assert revision.fee == 350
    settled_at = revision.fee_settled_at
    assert settled_at == AMENDED_AT
    assert attempt.status == "settled"
    assert PaymentReceipt.objects.filter(attempt=attempt).count() == 1
    receipt_id = PaymentReceipt.objects.get(attempt=attempt).pk

    now["value"] = AFTER_PAYMENT_AT
    after_payment = post_update(
        factory,
        customer.telegram_id,
        {
            "kind": "callback",
            "text": f"revision:amend:{order.reference}:2",
            "revision_text": "ویرایش پس از پرداخت",
        },
        "spec10-03-paid-after",
    )
    assert after_payment.status_code == 200, after_payment.data
    assert after_payment.data["version"] == 3
    assert after_payment.data["reference"] == reference
    assert after_payment.data["eligibility"] == "paid"
    assert after_payment.data["fee"] == 350
    assert after_payment.data["status"] == "awaiting_confirmation"
    assert after_payment.data["next_action"] == "await_confirmation"
    assert after_payment.data["submitted_at"] == SUBMITTED_AT.isoformat()
    assert after_payment.data["amended_at"] == AFTER_PAYMENT_AT.isoformat()

    revision.refresh_from_db()
    assert revision.version == 3
    assert revision.submitted_at == SUBMITTED_AT
    assert revision.eligibility == "paid"
    assert revision.fee == 350
    assert revision.status == "awaiting_confirmation"
    assert revision.fee_settled_at == settled_at
    assert revision.request_text == "ویرایش پس از پرداخت"
    assert PaymentAttempt.objects.filter(revision=revision).count() == 1
    assert PaymentAttempt.objects.get(reference=attempt_reference).status == "settled"
    assert list(
        PaymentReceipt.objects.filter(attempt=attempt).values_list("pk", flat=True)
    ) == [receipt_id]
    assert list(
        RevisionVersion.objects.filter(revision=revision)
        .order_by("version")
        .values_list("version", "submitted_at")
    ) == [
        (1, SUBMITTED_AT),
        (2, AMENDED_AT),
        (3, AFTER_PAYMENT_AT),
    ]
    revision_history = post_update(
        factory,
        customer.telegram_id,
        {"kind": "callback", "text": "view:order_history"},
        "spec10-03-paid-history",
    )
    assert revision_history.status_code == 200
    assert "ویرایش پس از پرداخت" in revision_history.data["message"]
