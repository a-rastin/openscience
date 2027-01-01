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
from orders.services import order_detail  # noqa: E402
from outbox import clock  # noqa: E402
from revisions.models import Revision, RevisionPrompt, RevisionVersion  # noqa: E402

FIRST_SEND_AT = datetime.datetime(2026, 9, 22, 8, 30, tzinfo=datetime.UTC)
SUBMIT_AT = datetime.datetime(2026, 10, 1, 12, 0, tzinfo=datetime.UTC)
STALE_AT = datetime.datetime(2026, 10, 2, 12, 0, tzinfo=datetime.UTC)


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
        message_id=711,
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


def amend_action_for(customer, order):
    detail = order_detail(customer, order.reference)
    return next(
        button["action"]
        for button in detail["buttons"]
        if button["text"] == "ویرایش درخواست اصلاحیه"
    )


@pytest.mark.django_db
def test_stale_amendment_action_never_modifies_a_newer_revision_same_version(
    settings, tmp_path, monkeypatch
):
    settings.PRIVATE_DOCUMENT_ROOT = tmp_path / "private-documents"
    monkeypatch.setattr(
        "access.views.require_channel_membership", lambda _telegram_id: None
    )
    now = {"value": SUBMIT_AT}
    monkeypatch.setattr(clock, "now", lambda: now["value"])
    customer = make_customer(103101)
    order = make_delivered_order(customer, "revision-stale-amend-103101")
    factory = APIRequestFactory()

    first = post_update(
        factory,
        customer.telegram_id,
        {
            "kind": "callback",
            "text": f"revision:submit:{order.reference}",
            "revision_text": "اصلاحیه الف",
        },
        "spec10-bug01-first",
    )
    assert first.status_code == 200, first.data
    revision_a = Revision.objects.get(reference=first.data["reference"])
    stale_action = amend_action_for(customer, order)

    Revision.objects.filter(pk=revision_a.pk).update(status="delivered")
    second = post_update(
        factory,
        customer.telegram_id,
        {
            "kind": "callback",
            "text": f"revision:submit:{order.reference}",
            "revision_text": "اصلاحیه ب",
        },
        "spec10-bug01-second",
    )
    assert second.status_code == 200, second.data
    revision_b = Revision.objects.get(reference=second.data["reference"])
    assert revision_b.version == 1

    now["value"] = STALE_AT
    stale = post_update(
        factory,
        customer.telegram_id,
        {
            "kind": "callback",
            "text": stale_action,
            "revision_text": "متن کهنه",
        },
        "spec10-bug01-stale",
    )
    assert stale.status_code == 409, stale.data
    assert stale.data["reason"] == "revision_locked"
    revision_b.refresh_from_db()
    assert revision_b.version == 1
    assert revision_b.request_text == "اصلاحیه ب"
    assert RevisionVersion.objects.filter(revision=revision_b).count() == 1


@pytest.mark.django_db
def test_prompt_bound_to_delivered_revision_never_modifies_a_newer_revision(
    settings, tmp_path, monkeypatch
):
    settings.PRIVATE_DOCUMENT_ROOT = tmp_path / "private-documents"
    monkeypatch.setattr(
        "access.views.require_channel_membership", lambda _telegram_id: None
    )
    now = {"value": SUBMIT_AT}
    monkeypatch.setattr(clock, "now", lambda: now["value"])
    customer = make_customer(103102)
    order = make_delivered_order(customer, "revision-stale-prompt-103102")
    factory = APIRequestFactory()

    first = post_update(
        factory,
        customer.telegram_id,
        {
            "kind": "callback",
            "text": f"revision:submit:{order.reference}",
            "revision_text": "اصلاحیه الف",
        },
        "spec10-bug01-prompt-first",
    )
    assert first.status_code == 200, first.data
    revision_a = Revision.objects.get(reference=first.data["reference"])
    Revision.objects.filter(pk=revision_a.pk).update(status="delivered")
    second = post_update(
        factory,
        customer.telegram_id,
        {
            "kind": "callback",
            "text": f"revision:submit:{order.reference}",
            "revision_text": "اصلاحیه ب",
        },
        "spec10-bug01-prompt-second",
    )
    assert second.status_code == 200, second.data
    revision_b = Revision.objects.get(reference=second.data["reference"])
    assert revision_b.version == 1

    RevisionPrompt.objects.update_or_create(
        customer=customer,
        defaults={
            "order": order,
            "revision": revision_a,
            "version": 1,
        },
    )
    now["value"] = STALE_AT
    stale_reply = post_update(
        factory,
        customer.telegram_id,
        {"kind": "message", "text": "پاسخ کهنه"},
        "spec10-bug01-stale-reply",
    )
    assert stale_reply.status_code == 409, stale_reply.data
    assert stale_reply.data["reason"] == "revision_locked"
    revision_b.refresh_from_db()
    assert revision_b.version == 1
    assert revision_b.request_text == "اصلاحیه ب"
    assert RevisionVersion.objects.filter(revision=revision_b).count() == 1
