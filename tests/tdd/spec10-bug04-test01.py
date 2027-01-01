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

FIRST_SEND_AT = datetime.datetime(2026, 9, 22, 8, 30, tzinfo=datetime.UTC)
SUBMIT_AT = datetime.datetime(2026, 10, 1, 12, 0, tzinfo=datetime.UTC)
TELEGRAM_MESSAGE_LIMIT = 4096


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
        message_id=741,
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


def revision_view_button(body, revision_reference):
    return next(
        (
            button
            for button in body.get("buttons", [])
            if button["action"] == f"revision:view:{revision_reference}"
        ),
        None,
    )


@pytest.mark.django_db
def test_long_revisions_show_bounded_previews_and_complete_view_action(
    settings, tmp_path, monkeypatch
):
    settings.PRIVATE_DOCUMENT_ROOT = tmp_path / "private-documents"
    monkeypatch.setattr(
        "access.views.require_channel_membership", lambda _telegram_id: None
    )
    monkeypatch.setattr(clock, "now", lambda: SUBMIT_AT)
    customer = make_customer(104401)
    first_order = make_delivered_order(
        customer, "revision-long-bug04-104401-first"
    )
    second_order = make_delivered_order(
        customer, "revision-long-bug04-104401-second"
    )
    first_text = ("متن اصلاحیه " * 400)[: TELEGRAM_MESSAGE_LIMIT - 1] + "ا"
    second_text = ("توضیح بلند " * 400)[: TELEGRAM_MESSAGE_LIMIT - 1] + "ب"
    assert len(first_text) == TELEGRAM_MESSAGE_LIMIT
    assert len(second_text) == TELEGRAM_MESSAGE_LIMIT
    factory = APIRequestFactory()

    first_submission = post_update(
        factory,
        customer.telegram_id,
        {
            "kind": "callback",
            "text": f"revision:submit:{first_order.reference}",
            "revision_text": first_text,
        },
        "spec10-bug04-first-submit",
    )
    assert first_submission.status_code == 200, first_submission.data
    second_submission = post_update(
        factory,
        customer.telegram_id,
        {
            "kind": "callback",
            "text": f"revision:submit:{second_order.reference}",
            "revision_text": second_text,
        },
        "spec10-bug04-second-submit",
    )
    assert second_submission.status_code == 200, second_submission.data
    first_reference = first_submission.data["reference"]
    second_reference = second_submission.data["reference"]
    assert Revision.objects.get(reference=first_reference).request_text == first_text
    assert (
        Revision.objects.get(reference=second_reference).request_text
        == second_text
    )

    history = post_update(
        factory,
        customer.telegram_id,
        {"kind": "callback", "text": "view:order_history"},
        "spec10-bug04-history",
    )
    assert history.status_code == 200, history.data
    history_message = history.data["message"]
    assert len(history_message) <= TELEGRAM_MESSAGE_LIMIT
    assert first_text not in history_message
    assert second_text not in history_message
    assert first_text[:80] in history_message
    assert second_text[:80] in history_message
    for reference in (first_reference, second_reference):
        button = revision_view_button(history.data, reference)
        assert button is not None
        assert len(button["action"].encode("utf-8")) <= 64

    detail = post_update(
        factory,
        customer.telegram_id,
        {"kind": "callback", "text": f"order:{first_order.reference}"},
        "spec10-bug04-detail",
    )
    assert detail.status_code == 200, detail.data
    assert len(detail.data["message"]) <= TELEGRAM_MESSAGE_LIMIT
    assert first_text not in detail.data["message"]
    assert first_text[:80] in detail.data["message"]
    detail_button = revision_view_button(detail.data, first_reference)
    assert detail_button is not None

    complete = post_update(
        factory,
        customer.telegram_id,
        {"kind": "callback", "text": detail_button["action"]},
        "spec10-bug04-complete",
    )
    assert complete.status_code == 200, complete.data
    assert first_text in complete.data["message"]
