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
from payments.models import PaymentObligation  # noqa: E402
from quotes.models import Quote  # noqa: E402
from revisions.models import Revision  # noqa: E402

FIRST_SEND_AT = datetime.datetime(2026, 9, 22, 8, 30, tzinfo=datetime.UTC)
SUBMITTED_AT = datetime.datetime(2026, 10, 1, 12, 0, tzinfo=datetime.UTC)


def make_customer(telegram_id):
    return Customer.objects.create(
        telegram_id=telegram_id, display_name=f"مشتری {telegram_id}"
    )


def make_delivered_order(customer, reference, *, offering="paper"):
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
        message_id=501,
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
    response = view(request)
    response.render() if hasattr(response, "render") else None
    return response


def response_body(response):
    if hasattr(response.data, "items"):
        return response.data
    if hasattr(response, "data"):
        return response.data
    return response


@pytest.mark.django_db
def test_submit_nonblank_revision_text_from_delivered_order_history(
    settings, tmp_path, monkeypatch
):
    settings.PRIVATE_DOCUMENT_ROOT = tmp_path / "private-documents"
    monkeypatch.setattr(
        "access.views.require_channel_membership", lambda _telegram_id: None
    )
    monkeypatch.setattr(clock, "now", lambda: SUBMITTED_AT)
    customer = make_customer(101001)
    order = make_delivered_order(customer, "revision-order-101001")
    factory = APIRequestFactory()

    history = post_update(
        factory,
        customer.telegram_id,
        {"kind": "callback", "text": "view:order_history"},
        "spec10-01-history",
    )
    assert history.status_code == 200
    history_body = response_body(history)
    assert any(
        button["action"] == f"revision:start:{order.reference}"
        for button in history_body.get("buttons", [])
    )

    prompt = post_update(
        factory,
        customer.telegram_id,
        {"kind": "callback", "text": f"revision:start:{order.reference}"},
        "spec10-01-prompt",
    )
    assert prompt.status_code == 200
    prompt_body = response_body(prompt)
    assert prompt_body["view"] == "revision_prompt"
    assert "اصلاحیه" in prompt_body["message"]

    submitted = post_update(
        factory,
        customer.telegram_id,
        {"kind": "message", "text": "لطفاً نتیجه را اصلاح کنید"},
        "spec10-01-submit",
    )
    assert submitted.status_code == 200
    body = response_body(submitted)
    assert body["version"] == 1
    assert body["eligibility"] == "free"
    assert body["fee"] == 0
    assert body["next_action"] == "await_confirmation"
    assert isinstance(body["reference"], str)
    assert body["submitted_at"] == SUBMITTED_AT.isoformat()
    assert body["revision"] == {
        "reference": body["reference"],
        "order_reference": order.reference,
        "version": 1,
        "submitted_at": SUBMITTED_AT.isoformat(),
        "eligibility": "free",
        "fee": 0,
        "status": "awaiting_confirmation",
        "next_action": "await_confirmation",
    }
    assert "اصلاحیه" in body["message"]

    revision = Revision.objects.get(order=order)
    assert revision.reference == body["reference"]
    assert revision.eligibility == "free"
    assert revision.fee == 0
    assert revision.status == "awaiting_confirmation"
    assert revision.version == 1
    assert revision.submitted_at == SUBMITTED_AT
    assert revision.request_text == "لطفاً نتیجه را اصلاح کنید"
    assert revision.document_reference == ""

    order.refresh_from_db()
    quote = Quote.objects.get(order=order)
    assert (order.state, order.version, order.title) == (
        "delivered",
        2,
        "پایان‌نامه",
    )
    assert (quote.option, quote.total, quote.duration) == (
        "standard",
        400,
        4,
    )
    assert sorted(
        PaymentObligation.objects.filter(quote=quote).values_list(
            "kind", "status"
        )
    ) == [("deposit", "paid"), ("final_payment", "paid")]
