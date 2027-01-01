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
AMEND_AT = datetime.datetime(2026, 10, 2, 12, 0, tzinfo=datetime.UTC)
CONFIRMED_AT = datetime.datetime(2026, 10, 3, 10, 0, tzinfo=datetime.UTC)
DUE_AT = CONFIRMED_AT + datetime.timedelta(hours=96)
STALE_AT = datetime.datetime(2026, 10, 4, 12, 0, tzinfo=datetime.UTC)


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
        message_id=705,
        sent_at=FIRST_SEND_AT,
    )
    return order


def post_update(factory, sender_id, body, retry_key=None):
    view = UpdateView.as_view()
    headers = {}
    if retry_key is not None:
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
def test_amendments_are_rejected_for_confirmed_or_delivered_revisions(
    settings, tmp_path, monkeypatch
):
    settings.PRIVATE_DOCUMENT_ROOT = tmp_path / "private-documents"
    monkeypatch.setattr(
        "access.views.require_channel_membership", lambda _telegram_id: None
    )
    now = {"value": SUBMIT_AT}
    monkeypatch.setattr(clock, "now", lambda: now["value"])
    customer = make_customer(103006)
    order = make_delivered_order(customer, "revision-locked-103006")
    factory = APIRequestFactory()

    submitted = post_update(
        factory,
        customer.telegram_id,
        {
            "kind": "callback",
            "text": f"revision:submit:{order.reference}",
            "revision_text": "نسخه اول",
        },
        "spec10-03-locked-submit",
    )
    assert submitted.status_code == 200
    reference = submitted.data["reference"]
    revision = Revision.objects.get(reference=reference)

    now["value"] = AMEND_AT
    amended = post_update(
        factory,
        customer.telegram_id,
        {
            "kind": "callback",
            "text": f"revision:amend:{order.reference}:1",
            "revision_text": "نسخه نهایی قبل از تأیید",
        },
        "spec10-03-locked-amend",
    )
    assert amended.status_code == 200
    assert amended.data["version"] == 2

    stale_prompt = post_update(
        factory,
        customer.telegram_id,
        {"kind": "callback", "text": f"revision:amend:{order.reference}:2"},
        "spec10-03-locked-prompt",
    )
    assert stale_prompt.status_code == 200
    assert stale_prompt.data["view"] == "revision_prompt"

    revision.status = "confirmed"
    revision.save(update_fields=["status"])
    Order.objects.filter(pk=order.pk).update(
        revision_confirmed_at=CONFIRMED_AT,
        revision_due_at=DUE_AT,
    )

    now["value"] = STALE_AT
    stale_message = post_update(
        factory,
        customer.telegram_id,
        {"kind": "message", "text": "اصلاحیه پس از تأیید"},
        "spec10-03-locked-message",
    )
    assert stale_message.status_code == 409, stale_message.data
    assert stale_message.data["reason"] == "revision_locked"

    direct = post_update(
        factory,
        customer.telegram_id,
        {
            "kind": "callback",
            "text": f"revision:amend:{order.reference}:2",
            "revision_text": "اصلاحیه مستقیم پس از تأیید",
        },
        "spec10-03-locked-direct",
    )
    assert direct.status_code == 409, direct.data
    assert direct.data["reason"] == "revision_locked"
    assert direct.data["revision"] == {
        "reference": reference,
        "order_reference": order.reference,
        "version": 2,
        "submitted_at": SUBMIT_AT.isoformat(),
        "eligibility": "free",
        "fee": 0,
        "status": "confirmed",
        "next_action": "await_confirmation",
        "request_text": "نسخه نهایی قبل از تأیید",
        "document_reference": "",
    }

    stale_version = post_update(
        factory,
        customer.telegram_id,
        {
            "kind": "callback",
            "text": f"revision:amend:{order.reference}:1",
            "revision_text": "اقدام کهنه ربات",
        },
        "spec10-03-locked-stale",
    )
    assert stale_version.status_code == 409, stale_version.data
    assert stale_version.data["reason"] == "revision_locked"

    stale_prompt_again = post_update(
        factory,
        customer.telegram_id,
        {"kind": "callback", "text": f"revision:amend:{order.reference}:1"},
        "spec10-03-locked-stale-prompt",
    )
    assert stale_prompt_again.status_code == 409, stale_prompt_again.data
    assert stale_prompt_again.data["reason"] == "revision_locked"

    revision.refresh_from_db()
    order.refresh_from_db()
    assert revision.version == 2
    assert revision.request_text == "نسخه نهایی قبل از تأیید"
    assert revision.document_reference == ""
    assert revision.status == "confirmed"
    assert RevisionVersion.objects.filter(revision=revision).count() == 2
    assert order.revision_confirmed_at == CONFIRMED_AT
    assert order.revision_due_at == DUE_AT

    delivered_order = make_delivered_order(
        customer, "revision-locked-delivered-103006"
    )
    delivered_revision = Revision.objects.create(
        order=delivered_order,
        reference="delivered-revision-103006",
        fee=0,
        status="delivered",
        eligibility="free",
        version=1,
        submitted_at=SUBMIT_AT,
        request_text="محتوای تحویل‌شده",
    )
    RevisionVersion.objects.create(
        revision=delivered_revision,
        version=1,
        request_text="محتوای تحویل‌شده",
        submitted_at=SUBMIT_AT,
    )
    delivered_attempt = post_update(
        factory,
        customer.telegram_id,
        {
            "kind": "callback",
            "text": f"revision:amend:{delivered_order.reference}:1",
            "revision_text": "اصلاحیه روی تحویل‌شده",
        },
        "spec10-03-locked-delivered",
    )
    assert delivered_attempt.status_code == 409, delivered_attempt.data
    assert delivered_attempt.data["reason"] == "revision_locked"
    delivered_revision.refresh_from_db()
    assert delivered_revision.status == "delivered"
    assert delivered_revision.version == 1
    assert delivered_revision.request_text == "محتوای تحویل‌شده"
    assert RevisionVersion.objects.filter(
        revision=delivered_revision
    ).count() == 1
