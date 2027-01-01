import datetime
import hashlib
import os

import pytest

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "openscience.test_settings")

import django

django.setup()

from rest_framework.test import APIRequestFactory  # noqa: E402

from access.membership import (  # noqa: E402
    ChannelMembershipRequired,
    MembershipCheckUnavailable,
)
from access.models import Customer  # noqa: E402
from access.views import UpdateView  # noqa: E402
from orders.delivery import first_confirmed_original_delivery  # noqa: E402
from orders.models import (  # noqa: E402
    DeliveryAttempt,
    DeliverySend,
    FileReference,
    Order,
)
from orders.services import order_detail  # noqa: E402
from outbox import clock  # noqa: E402
from outbox.models import OutboxWork  # noqa: E402
from outbox.worker import process_outbox_work  # noqa: E402
from payments.models import PaymentObligation  # noqa: E402
from quotes.models import Quote  # noqa: E402
from revisions.models import Revision  # noqa: E402

FIRST_SEND_AT = datetime.datetime(2026, 9, 22, 8, 30, tzinfo=datetime.UTC)
CUTOFF_AT = datetime.datetime(2026, 10, 22, 8, 30, tzinfo=datetime.UTC)
EARLIER = datetime.datetime(2026, 9, 1, 0, 0, tzinfo=datetime.UTC)
ARCHIVE_BYTES = b"PK\x03\x04spec10-ticket01-archive"


class RecordingTelegram:
    def __init__(self, message_id, sent_at):
        self.message_id = message_id
        self.sent_at = sent_at
        self.uploads = []

    def send_document_bytes(self, chat_id, filename, content, *, caption=None):
        self.uploads.append((chat_id, filename, content))
        return {
            "ok": True,
            "result": {
                "message_id": self.message_id,
                "date": int(self.sent_at.timestamp()),
            },
        }


def make_customer(telegram_id):
    return Customer.objects.create(
        telegram_id=telegram_id, display_name=f"مشتری {telegram_id}"
    )


def make_delivered_order(customer, reference, *, with_send=True):
    order = Order.objects.create(
        customer=customer,
        reference=reference,
        title="پایان‌نامه",
        researcher_name="پژوهشگر",
        offering="paper",
        state="delivered",
        intake_completed=True,
        version=2,
        accepted_at=EARLIER,
        due_at=EARLIER + datetime.timedelta(days=4),
    )
    archive = FileReference.objects.create(
        order=order,
        reference=f"archive-{reference}",
        purpose="archive",
        available=True,
        version=order.version,
    )
    if with_send:
        DeliverySend.objects.create(
            order=order,
            file_reference=archive,
            version=order.version,
            recipient_telegram_id=customer.telegram_id,
            message_id=503,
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
def test_denies_foreign_membership_and_orders_without_confirmed_original_send(
    settings, tmp_path, monkeypatch
):
    settings.PRIVATE_DOCUMENT_ROOT = tmp_path / "private-documents"
    monkeypatch.setattr(clock, "now", lambda: CUTOFF_AT)
    membership_mode = {"mode": "member"}

    def membership_check(_telegram_id):
        if membership_mode["mode"] == "left":
            raise ChannelMembershipRequired("https://t.me/channel")
        if membership_mode["mode"] == "timeout":
            raise MembershipCheckUnavailable()
        return None

    monkeypatch.setattr(
        "access.views.require_channel_membership", membership_check
    )
    owner = make_customer(101013)
    foreign = make_customer(101014)
    order = make_delivered_order(owner, "revision-denial-order-101013")
    no_send = make_delivered_order(
        owner, "revision-no-send-101013", with_send=False
    )
    no_send_archive = FileReference.objects.get(order=no_send)
    DeliveryAttempt.objects.create(
        order=no_send,
        file_reference=no_send_archive,
        version=no_send.version,
        recipient_telegram_id=owner.telegram_id,
        status="uncertain",
        failure_reason="telegram_outcome_uncertain",
        outcome={"state": "uncertain"},
    )
    factory = APIRequestFactory()

    foreign_start = post_update(
        factory,
        foreign.telegram_id,
        {"kind": "callback", "text": f"revision:start:{order.reference}"},
        "spec10-03-foreign",
    )
    assert foreign_start.status_code == 404
    foreign_submit = post_update(
        factory,
        foreign.telegram_id,
        {
            "kind": "callback",
            "text": f"revision:submit:{order.reference}",
            "revision_text": "اصلاحیه",
        },
        "spec10-03-foreign-submit",
    )
    assert foreign_submit.status_code == 404

    membership_mode["mode"] = "left"
    left = post_update(
        factory,
        owner.telegram_id,
        {"kind": "callback", "text": f"revision:start:{order.reference}"},
        "spec10-03-left",
    )
    assert left.status_code == 403
    assert left.data["reason"] == "channel_membership_required"
    membership_mode["mode"] = "timeout"
    timeout = post_update(
        factory,
        owner.telegram_id,
        {"kind": "callback", "text": f"revision:start:{order.reference}"},
        "spec10-03-timeout",
    )
    assert timeout.status_code == 503
    assert timeout.data["reason"] == "membership_check_unavailable"
    membership_mode["mode"] = "member"

    history = post_update(
        factory,
        owner.telegram_id,
        {"kind": "callback", "text": "view:order_history"},
        "spec10-03-history",
    )
    assert history.status_code == 200
    assert not any(
        button["action"] == f"revision:start:{no_send.reference}"
        for button in history.data.get("buttons", [])
    )
    assert any(
        button["action"] == f"revision:start:{order.reference}"
        for button in history.data.get("buttons", [])
    )
    detail = order_detail(owner, no_send.reference)
    assert not any(
        button["action"] == f"revision:start:{no_send.reference}"
        for button in detail.get("buttons", [])
    )

    no_send_start = post_update(
        factory,
        owner.telegram_id,
        {"kind": "callback", "text": f"revision:start:{no_send.reference}"},
        "spec10-03-no-send",
    )
    assert no_send_start.status_code == 409
    assert no_send_start.data["reason"] == "revision_ineligible"
    no_send_submit = post_update(
        factory,
        owner.telegram_id,
        {
            "kind": "callback",
            "text": f"revision:submit:{no_send.reference}",
            "revision_text": "اصلاحیه",
        },
        "spec10-03-no-send-submit",
    )
    assert no_send_submit.status_code == 409
    assert no_send_submit.data["reason"] == "revision_ineligible"
    assert Revision.objects.count() == 0


@pytest.mark.django_db
def test_release_after_membership_rejoin_starts_revision_month_at_telegram_send(
    settings, tmp_path, monkeypatch
):
    settings.PRIVATE_DOCUMENT_ROOT = tmp_path / "private-documents"
    customer = make_customer(101015)
    order = Order.objects.create(
        customer=customer,
        reference="revision-rejoin-101015",
        title="پایان‌نامه",
        researcher_name="پژوهشگر",
        offering="paper",
        state="paid_awaiting_delivery",
        intake_completed=True,
        version=1,
        accepted_at=EARLIER,
        due_at=EARLIER + datetime.timedelta(days=4),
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
    root = tmp_path / "private-documents"
    root.mkdir(parents=True)
    path = root / "rejoin-archive-101015"
    path.write_bytes(ARCHIVE_BYTES)
    archive = FileReference.objects.create(
        order=order,
        reference="rejoin-archive-101015",
        purpose="archive",
        available=True,
        storage_path=str(path),
        checksum=hashlib.sha256(ARCHIVE_BYTES).hexdigest(),
        size=len(ARCHIVE_BYTES),
        version=order.version,
    )
    work = OutboxWork.objects.create(
        work_type="file_release",
        effect_key=f"release:{order.reference}:v{order.version}",
        target_version=order.version,
        payload={
            "order_reference": order.reference,
            "telegram_id": customer.telegram_id,
            "document_reference": archive.reference,
        },
        next_retry_at=EARLIER,
    )
    mode = {"member": False}

    def worker_membership(_telegram_id):
        if not mode["member"]:
            raise ChannelMembershipRequired("https://t.me/channel")
        return None

    monkeypatch.setattr(
        "outbox.worker.require_channel_membership", worker_membership
    )
    waiting = process_outbox_work(
        work.id, telegram=RecordingTelegram(700, FIRST_SEND_AT), now=EARLIER
    )
    assert waiting.status == "waiting_for_membership"
    assert not DeliverySend.objects.filter(order=order).exists()

    mode["member"] = True
    sent = process_outbox_work(
        work.id,
        telegram=RecordingTelegram(701, FIRST_SEND_AT),
        now=FIRST_SEND_AT,
    )
    assert sent.status == "completed"
    first = first_confirmed_original_delivery(order)
    assert first.message_id == 701
    assert first.sent_at == FIRST_SEND_AT

    monkeypatch.setattr(clock, "now", lambda: CUTOFF_AT)
    monkeypatch.setattr(
        "access.views.require_channel_membership", lambda _telegram_id: None
    )
    factory = APIRequestFactory()
    history = post_update(
        factory,
        customer.telegram_id,
        {"kind": "callback", "text": "view:order_history"},
        "spec10-03-rejoin-history",
    )
    assert history.status_code == 200
    assert any(
        button["action"] == f"revision:start:{order.reference}"
        for button in history.data.get("buttons", [])
    )
    prompt = post_update(
        factory,
        customer.telegram_id,
        {"kind": "callback", "text": f"revision:start:{order.reference}"},
        "spec10-03-rejoin-prompt",
    )
    assert prompt.status_code == 200
    submitted = post_update(
        factory,
        customer.telegram_id,
        {"kind": "message", "text": "اصلاحیه پس از بازگشت"},
        "spec10-03-rejoin-submit",
    )
    assert submitted.status_code == 200
    assert submitted.data["submitted_at"] == CUTOFF_AT.isoformat()
    assert submitted.data["eligibility"] == "free"
    assert submitted.data["fee"] == 0
