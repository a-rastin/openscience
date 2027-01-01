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
from revisions.models import Revision  # noqa: E402

FIRST_SEND_AT = datetime.datetime(2026, 8, 1, 8, 30, tzinfo=datetime.UTC)
SUBMITTED_AT = datetime.datetime(2026, 10, 1, 12, 0, tzinfo=datetime.UTC)
AMENDED_AT = datetime.datetime(2026, 10, 1, 12, 5, tzinfo=datetime.UTC)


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
        message_id=731,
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


def payment_buttons(body):
    return [
        button
        for button in body.get("buttons", [])
        if button["action"].startswith("pay:revision_fee:")
    ]


@pytest.mark.django_db
def test_settled_paid_revision_amendment_hides_payment_button(
    settings, tmp_path, monkeypatch
):
    settings.PRIVATE_DOCUMENT_ROOT = tmp_path / "private-documents"
    monkeypatch.setattr(
        "access.views.require_channel_membership", lambda _telegram_id: None
    )
    now = {"value": SUBMITTED_AT}
    monkeypatch.setattr(clock, "now", lambda: now["value"])
    customer = make_customer(103301)
    order = make_delivered_order(customer, "revision-settled-bug03-103301")
    factory = APIRequestFactory()

    submitted = post_update(
        factory,
        customer.telegram_id,
        {
            "kind": "callback",
            "text": f"revision:submit:{order.reference}",
            "revision_text": "درخواست پرداختی",
        },
        "spec10-bug03-submit",
    )
    assert submitted.status_code == 200, submitted.data
    assert submitted.data["eligibility"] == "paid"
    assert submitted.data["status"] == "awaiting_fee"
    assert submitted.data["next_action"] == (
        f"pay:revision_fee:{submitted.data['reference']}"
    )
    assert len(payment_buttons(submitted.data)) == 1
    revision = Revision.objects.get(reference=submitted.data["reference"])

    Revision.objects.filter(pk=revision.pk).update(
        status="awaiting_confirmation",
        fee_settled_at=SUBMITTED_AT,
    )
    now["value"] = AMENDED_AT
    amended = post_update(
        factory,
        customer.telegram_id,
        {
            "kind": "callback",
            "text": (
                f"revision:amend:{order.reference}:"
                f"{revision.reference}:1"
            ),
            "revision_text": "ویرایش پس از پرداخت",
        },
        "spec10-bug03-amend-settled",
    )
    assert amended.status_code == 200, amended.data
    assert amended.data["view"] == "revision_amended"
    assert amended.data["eligibility"] == "paid"
    assert amended.data["status"] == "awaiting_confirmation"
    assert amended.data["next_action"] == "await_confirmation"
    assert payment_buttons(amended.data) == []

    history = post_update(
        factory,
        customer.telegram_id,
        {"kind": "callback", "text": "view:order_history"},
        "spec10-bug03-history",
    )
    assert history.status_code == 200, history.data
    assert payment_buttons(history.data) == []

    detail = post_update(
        factory,
        customer.telegram_id,
        {"kind": "callback", "text": f"order:{order.reference}"},
        "spec10-bug03-detail",
    )
    assert detail.status_code == 200, detail.data
    assert payment_buttons(detail.data) == []
