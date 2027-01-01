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
from revisions.models import Revision, RevisionVersion  # noqa: E402

FIRST_SEND_AT = datetime.datetime(2026, 9, 22, 8, 30, tzinfo=datetime.UTC)
SUBMIT_AT = datetime.datetime(2026, 10, 1, 12, 0, tzinfo=datetime.UTC)
RACE_AT = datetime.datetime(2026, 10, 2, 12, 0, tzinfo=datetime.UTC)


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
        message_id=704,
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
def test_amendment_version_conflict_and_retry_idempotency(
    settings, tmp_path, monkeypatch
):
    settings.PRIVATE_DOCUMENT_ROOT = tmp_path / "private-documents"
    monkeypatch.setattr(
        "access.views.require_channel_membership", lambda _telegram_id: None
    )
    now = {"value": SUBMIT_AT}
    monkeypatch.setattr(clock, "now", lambda: now["value"])
    customer = make_customer(103005)
    order = make_delivered_order(customer, "revision-amend-race-103005")
    factory = APIRequestFactory()

    submitted = post_update(
        factory,
        customer.telegram_id,
        {
            "kind": "callback",
            "text": f"revision:submit:{order.reference}",
            "revision_text": "نسخه پایه",
        },
        "spec10-03-race-submit",
    )
    assert submitted.status_code == 200
    reference = submitted.data["reference"]
    revision = Revision.objects.get(reference=reference)

    now["value"] = RACE_AT
    winning_body = {
        "kind": "callback",
        "text": f"revision:amend:{order.reference}:1",
        "revision_text": "نسخه برنده",
    }
    winning = post_update(
        factory, customer.telegram_id, winning_body, "spec10-03-race-a"
    )
    assert winning.status_code == 200, winning.data
    assert winning.data["version"] == 2

    conflicting = post_update(
        factory,
        customer.telegram_id,
        {
            "kind": "callback",
            "text": f"revision:amend:{order.reference}:1",
            "revision_text": "نسخه بازنده",
        },
        "spec10-03-race-b",
    )
    assert conflicting.status_code == 409, conflicting.data
    assert conflicting.data["reason"] == "revision_version_conflict"
    assert conflicting.data["revision"] == {
        "reference": reference,
        "order_reference": order.reference,
        "version": 2,
        "submitted_at": SUBMIT_AT.isoformat(),
        "eligibility": "free",
        "fee": 0,
        "status": "awaiting_confirmation",
        "next_action": "await_confirmation",
        "request_text": "نسخه برنده",
        "document_reference": "",
    }

    replay = post_update(
        factory, customer.telegram_id, winning_body, "spec10-03-race-a"
    )
    assert replay.status_code == 200, replay.data
    assert replay.data == winning.data
    revision.refresh_from_db()
    assert revision.version == 2
    assert revision.request_text == "نسخه برنده"
    assert list(
        RevisionVersion.objects.filter(revision=revision)
        .order_by("version")
        .values_list("version", "request_text")
    ) == [(1, "نسخه پایه"), (2, "نسخه برنده")]

    changed_retry = post_update(
        factory,
        customer.telegram_id,
        {
            "kind": "callback",
            "text": f"revision:amend:{order.reference}:1",
            "revision_text": "محتوای متفاوت",
        },
        "spec10-03-race-a",
    )
    assert changed_retry.status_code == 409, changed_retry.data
    assert changed_retry.data["reason"] == "retry_key_conflict"
    revision.refresh_from_db()
    assert revision.version == 2
    assert revision.request_text == "نسخه برنده"
    assert RevisionVersion.objects.filter(revision=revision).count() == 2
