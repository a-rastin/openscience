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

FIRST_SEND_AT = datetime.datetime(2026, 11, 25, 12, 0, tzinfo=datetime.UTC)
CUTOFF_AT = datetime.datetime(2026, 12, 25, 12, 0, tzinfo=datetime.UTC)
LATE_AT = datetime.datetime(2026, 12, 25, 12, 0, 1, tzinfo=datetime.UTC)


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
        message_id=508,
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
def test_revision_entitlement_atomic_replay_and_second_request_block(
    settings, tmp_path, monkeypatch
):
    settings.PRIVATE_DOCUMENT_ROOT = tmp_path / "private-documents"
    monkeypatch.setattr(
        "access.views.require_channel_membership", lambda _telegram_id: None
    )
    monkeypatch.setattr(clock, "now", lambda: CUTOFF_AT)
    customer = make_customer(101017)
    order = make_delivered_order(customer, "revision-race-timely-101017")
    factory = APIRequestFactory()

    input_a = {
        "kind": "callback",
        "text": f"revision:submit:{order.reference}",
        "revision_text": "اصلاحیه الف",
    }
    input_b = {
        "kind": "callback",
        "text": f"revision:submit:{order.reference}",
        "revision_text": "اصلاحیه ب",
    }
    first = post_update(factory, customer.telegram_id, input_a, "spec10-17-a")
    assert first.status_code == 200
    conflict = post_update(
        factory, customer.telegram_id, input_b, "spec10-17-b"
    )
    assert conflict.status_code == 409
    assert conflict.data["reason"] == "revision_already_open"
    assert Revision.objects.filter(order=order).count() == 1
    assert (
        Revision.objects.filter(order=order, eligibility="free").count() == 1
    )
    # A second distinct retry key cannot insert a second open Revision even at
    # the database constraint seam.
    from django.db import IntegrityError, transaction

    with pytest.raises(IntegrityError):
        with transaction.atomic():
            Revision.objects.create(
                order=order,
                reference="race-forced-second-101017",
                fee=0,
                status="awaiting_confirmation",
                eligibility="free",
                version=1,
                submitted_at=CUTOFF_AT,
            )

    replay = post_update(
        factory, customer.telegram_id, input_a, "spec10-17-a"
    )
    assert replay.status_code == 200
    assert replay.data == first.data
    changed = post_update(
        factory,
        customer.telegram_id,
        {
            "kind": "callback",
            "text": f"revision:submit:{order.reference}",
            "revision_text": "اصلاحیه متفاوت",
        },
        "spec10-17-a",
    )
    assert changed.status_code == 409
    assert changed.data["reason"] == "retry_key_conflict"
    assert Revision.objects.filter(order=order).count() == 1

    second = post_update(
        factory,
        customer.telegram_id,
        {
            "kind": "callback",
            "text": f"revision:submit:{order.reference}",
            "revision_text": "درخواست دوم",
        },
        "spec10-17-second",
    )
    assert second.status_code == 409
    assert second.data["reason"] == "revision_already_open"

    monkeypatch.setattr(clock, "now", lambda: LATE_AT)
    late_order = make_delivered_order(customer, "revision-race-late-101017")
    late = post_update(
        factory,
        customer.telegram_id,
        {
            "kind": "callback",
            "text": f"revision:submit:{late_order.reference}",
            "revision_text": "اصلاحیه دیر",
        },
        "spec10-17-late",
    )
    assert late.status_code == 200
    assert late.data["eligibility"] == "paid"
    assert late.data["fee"] == 350
    assert (
        Revision.objects.filter(
            order=late_order, eligibility="free"
        ).count()
        == 0
    )
    assert (
        Revision.objects.filter(order=late_order, fee=0).count() == 0
    )
    blocked = post_update(
        factory,
        customer.telegram_id,
        {"kind": "callback", "text": f"revision:start:{late_order.reference}"},
        "spec10-17-blocked",
    )
    assert blocked.status_code == 409
    assert blocked.data["reason"] == "revision_already_open"
