import datetime
import os

import pytest

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "openscience.test_settings")

import django

django.setup()

from rest_framework.test import APIRequestFactory  # noqa: E402

from access.models import Customer  # noqa: E402
from access.views import UpdateView  # noqa: E402
from orders.models import DeliverySend, FileReference, Order  # noqa: E402
from outbox import clock  # noqa: E402
from payments.models import PaymentAttempt, PaymentObligation  # noqa: E402
from quotes.models import Quote  # noqa: E402
from revisions.models import Revision  # noqa: E402

FIRST_SEND_AT = datetime.datetime(2026, 8, 1, 8, 30, tzinfo=datetime.UTC)
RECENT_SEND_AT = datetime.datetime(2026, 9, 20, 8, 30, tzinfo=datetime.UTC)
SUBMITTED_AT = datetime.datetime(2026, 10, 1, 12, 0, tzinfo=datetime.UTC)


def make_customer(telegram_id):
    return Customer.objects.create(
        telegram_id=telegram_id, display_name=f"مشتری {telegram_id}"
    )


def make_delivered_order(customer, reference, offering="paper", send_at=RECENT_SEND_AT):
    order = Order.objects.create(
        customer=customer,
        reference=reference,
        title="پایان‌نامه",
        researcher_name="پژوهشگر",
        offering=offering,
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
        message_id=602,
        sent_at=send_at,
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
def test_revision_checkout_guards_resume_and_competing_attempt(
    settings, tmp_path, monkeypatch
):
    settings.PRIVATE_DOCUMENT_ROOT = tmp_path / "private-documents"
    monkeypatch.setattr(
        "access.views.require_channel_membership", lambda _telegram_id: None
    )
    monkeypatch.setattr(clock, "now", lambda: SUBMITTED_AT)
    owner = make_customer(101202)
    other = make_customer(101203)
    factory = APIRequestFactory()

    free_reference = "revision-guard-free-101202"
    free_order = make_delivered_order(owner, free_reference)
    free_submit = post_update(
        factory,
        owner.telegram_id,
        {
            "kind": "callback",
            "text": f"revision:submit:{free_reference}",
            "revision_text": "اصلاحیه رایگان",
        },
        "spec10-t02-free",
    )
    assert free_submit.status_code == 200
    free_revision = Revision.objects.get(order=free_order)
    history = post_update(
        factory,
        owner.telegram_id,
        {"kind": "callback", "text": "view:order_history"},
    )
    assert history.status_code == 200
    assert not any(
        button["action"].startswith("pay:revision_fee:")
        for button in history.data.get("buttons", [])
    )
    free_checkout = post_update(
        factory,
        owner.telegram_id,
        {
            "kind": "callback",
            "text": f"pay:revision_fee:{free_revision.reference}",
        },
    )
    assert free_checkout.status_code == 409
    assert free_checkout.data["reason"] == "revision_fee_not_required"

    settled_order = make_delivered_order(owner, "revision-guard-settled-101202")
    settled_revision = Revision.objects.create(
        order=settled_order,
        reference="revision-guard-settled-ref-101202",
        fee=100,
        status="awaiting_confirmation",
        eligibility="paid",
        fee_settled_at=SUBMITTED_AT,
    )
    settled_checkout = post_update(
        factory,
        owner.telegram_id,
        {
            "kind": "callback",
            "text": f"pay:revision_fee:{settled_revision.reference}",
        },
    )
    assert settled_checkout.status_code == 409
    assert settled_checkout.data["reason"] == "revision_fee_already_paid"

    foreign_order = make_delivered_order(other, "revision-guard-foreign-101203")
    foreign_revision = Revision.objects.create(
        order=foreign_order,
        reference="revision-guard-foreign-ref-101203",
        fee=350,
        status="awaiting_fee",
        eligibility="paid",
    )
    foreign_checkout = post_update(
        factory,
        owner.telegram_id,
        {
            "kind": "callback",
            "text": f"pay:revision_fee:{foreign_revision.reference}",
        },
    )
    assert foreign_checkout.status_code == 404
    assert foreign_checkout.data["reason"] == "revision_not_found"
    assert foreign_revision.reference not in str(foreign_checkout.data)

    payable_order = make_delivered_order(
        owner, "revision-guard-payable-101202", send_at=FIRST_SEND_AT
    )
    payable = post_update(
        factory,
        owner.telegram_id,
        {
            "kind": "callback",
            "text": "revision:submit:revision-guard-payable-101202",
            "revision_text": "اصلاحیه پرداختی",
        },
        "spec10-t02-payable",
    )
    assert payable.status_code == 200
    payable_revision = Revision.objects.get(order=payable_order)
    assert payable_revision.fee == 350
    assert payable_revision.status == "awaiting_fee"

    tampered_body = post_update(
        factory,
        owner.telegram_id,
        {
            "kind": "callback",
            "text": f"pay:revision_fee:{payable_revision.reference}",
            "amount": 349,
        },
    )
    assert tampered_body.status_code == 400
    assert tampered_body.data["reason"] == "amount_mismatch"
    tampered_action = post_update(
        factory,
        owner.telegram_id,
        {
            "kind": "callback",
            "text": f"pay:revision_fee:{payable_revision.reference}:349",
        },
    )
    assert tampered_action.status_code == 400
    assert tampered_action.data["reason"] == "amount_mismatch"
    assert not PaymentAttempt.objects.filter(
        customer=owner, revision=payable_revision
    ).exists()

    started = post_update(
        factory,
        owner.telegram_id,
        {
            "kind": "callback",
            "text": f"pay:revision_fee:{payable_revision.reference}",
        },
    )
    assert started.status_code == 200, started.data
    attempt_reference = started.data["attempt"]["reference"]
    payload = started.data["invoice"]["payload"]
    retried = post_update(
        factory,
        owner.telegram_id,
        {
            "kind": "callback",
            "text": f"pay:revision_fee:{payable_revision.reference}",
        },
    )
    assert retried.status_code == 200
    assert retried.data["attempt"]["reference"] == attempt_reference
    assert retried.data["invoice"]["payload"] == payload
    assert PaymentAttempt.objects.filter(
        customer=owner, revision=payable_revision
    ).count() == 1

    competing = post_update(
        factory,
        owner.telegram_id,
        {"kind": "callback", "text": "pay:top_up:100"},
    )
    assert competing.status_code == 409
    assert competing.data["reason"] == "active_attempt_exists"
    assert competing.data["active_attempt"]["reference"] == attempt_reference
    assert competing.data["active_attempt"]["purpose"] == "revision_fee"

    cancelled = post_update(
        factory,
        owner.telegram_id,
        {"kind": "callback", "text": f"pay:cancel:{attempt_reference}"},
    )
    assert cancelled.status_code == 200
    top_up = post_update(
        factory,
        owner.telegram_id,
        {"kind": "callback", "text": "pay:top_up:100"},
    )
    assert top_up.status_code == 200
    top_up_reference = top_up.data["attempt"]["reference"]
    blocked = post_update(
        factory,
        owner.telegram_id,
        {
            "kind": "callback",
            "text": f"pay:revision_fee:{payable_revision.reference}",
        },
    )
    assert blocked.status_code == 409
    assert blocked.data["reason"] == "active_attempt_exists"
    assert blocked.data["active_attempt"]["reference"] == top_up_reference
    assert blocked.data["active_attempt"]["purpose"] == "top_up"
    post_update(
        factory,
        owner.telegram_id,
        {"kind": "callback", "text": f"pay:cancel:{top_up_reference}"},
    )

    free_entitlement_order = make_delivered_order(
        owner, "revision-guard-free-entitlement-101202"
    )
    free_entitlement = Revision.objects.create(
        order=free_entitlement_order,
        reference="revision-guard-free-entitlement-ref-101202",
        fee=350,
        status="awaiting_fee",
        eligibility="free",
    )
    free_entitlement_checkout = post_update(
        factory,
        owner.telegram_id,
        {
            "kind": "callback",
            "text": f"pay:revision_fee:{free_entitlement.reference}",
        },
    )
    assert free_entitlement_checkout.status_code == 409
    assert free_entitlement_checkout.data["reason"] == "revision_fee_not_required"
    assert not PaymentAttempt.objects.filter(
        customer=owner, revision=free_entitlement
    ).exists()
