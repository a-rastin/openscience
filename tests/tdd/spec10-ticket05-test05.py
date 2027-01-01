import datetime
import hashlib
import io
import os
import zipfile

import pytest

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "openscience.test_settings")

import django

django.setup()

from django.contrib.auth import get_user_model  # noqa: E402
from rest_framework.test import APIRequestFactory  # noqa: E402

from access.models import Customer  # noqa: E402
from access.views import UpdateView  # noqa: E402
from orders.delivery import (  # noqa: E402
    first_confirmed_original_delivery,
    retrieve_order_archive,
)
from orders.documents import register_delivery_archive  # noqa: E402
from orders.models import DeliverySend, FileReference, Order  # noqa: E402
from outbox import clock  # noqa: E402
from outbox.telegram import TelegramError  # noqa: E402
from outbox.worker import process_outbox_work  # noqa: E402
from payments.models import PaymentObligation  # noqa: E402
from quotes.models import Quote  # noqa: E402
from referrals.models import Reward  # noqa: E402
from revisions import services as revisions  # noqa: E402
from revisions.models import (  # noqa: E402
    OPEN_REVISION_STATUSES,
    Revision,
    RevisionVersion,
)

FIRST_SEND_AT = datetime.datetime(2026, 9, 20, 8, 30, tzinfo=datetime.UTC)
LATE_FIRST_SEND_AT = datetime.datetime(2026, 8, 1, 8, 30, tzinfo=datetime.UTC)
FREE_SUBMIT_AT = datetime.datetime(2026, 10, 1, 12, 0, tzinfo=datetime.UTC)
FREE_SECOND_SUBMIT_AT = datetime.datetime(2026, 10, 5, 12, 0, tzinfo=datetime.UTC)
PAID_SUBMIT_AT = datetime.datetime(2026, 9, 10, 12, 0, tzinfo=datetime.UTC)
PAID_SECOND_SUBMIT_AT = datetime.datetime(2026, 9, 25, 12, 0, tzinfo=datetime.UTC)
CONFIRM_AT = datetime.datetime(2026, 10, 2, 10, 0, tzinfo=datetime.UTC)
PAID_CONFIRM_AT = datetime.datetime(2026, 9, 12, 10, 0, tzinfo=datetime.UTC)
SEND_AT = datetime.datetime(2026, 10, 3, 10, 0, tzinfo=datetime.UTC)
PAID_SEND_AT = datetime.datetime(2026, 9, 20, 10, 0, tzinfo=datetime.UTC)
NOW = datetime.datetime(2026, 10, 3, 9, 0, tzinfo=datetime.UTC)


class RecordingTelegram:
    def __init__(self, sent_at=SEND_AT, message_id=910):
        self.sent_at = sent_at
        self.message_id = message_id
        self.uploads = []

    def send_document_bytes(self, chat_id, filename, content, *, caption=None):
        self.uploads.append((chat_id, filename, content))
        return {
            "ok": True,
            "result": {
                "message_id": self.message_id + len(self.uploads) - 1,
                "date": int(self.sent_at.timestamp()),
            },
        }


def make_zip(entries):
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as archive:
        for name, content in entries:
            info = zipfile.ZipInfo(name)
            info.external_attr = 0o100644 << 16
            archive.writestr(info, content)
    return buffer.getvalue()


def make_docx():
    return make_zip(
        [
            ("[Content_Types].xml", b"<Types/>"),
            ("word/document.xml", b"<w:document/>"),
        ]
    )


def paper_archive(label=b"MAIN"):
    return make_zip(
        [
            (
                "main.pdf",
                b"%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n"
                + label
                + b"\n%%EOF\n",
            ),
            ("main.docx", make_docx()),
        ]
    )


def make_customer(telegram_id, name=None):
    return Customer.objects.create(
        telegram_id=telegram_id,
        display_name=name or f"مشتری {telegram_id}",
    )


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


def seed_order(settings, customer, reference, sent_at):
    order = Order.objects.create(
        customer=customer,
        reference=reference,
        title="پایان‌نامه",
        researcher_name="پژوهشگر",
        offering="paper",
        state="delivered",
        intake_completed=True,
        version=2,
        accepted_at=datetime.datetime(2026, 8, 25, 8, 0, tzinfo=datetime.UTC),
        due_at=datetime.datetime(2026, 8, 29, 8, 0, tzinfo=datetime.UTC),
    )
    quote = Quote.objects.create(
        order=order, option="standard", total=400, duration=4
    )
    deposit = PaymentObligation.objects.create(
        quote=quote, kind="deposit", amount=200, status="paid"
    )
    final = PaymentObligation.objects.create(
        quote=quote, kind="final_payment", amount=200, status="paid"
    )
    original_bytes = paper_archive(reference.encode())
    root = settings.PRIVATE_DOCUMENT_ROOT
    root.mkdir(parents=True, exist_ok=True)
    original_ref = f"original-{reference}"
    path = root / original_ref
    path.write_bytes(original_bytes)
    original = FileReference.objects.create(
        order=order,
        reference=original_ref,
        purpose="archive",
        available=True,
        storage_path=str(path),
        checksum=hashlib.sha256(original_bytes).hexdigest(),
        size=len(original_bytes),
        version=2,
    )
    original_send = DeliverySend.objects.create(
        order=order,
        file_reference=original,
        version=2,
        recipient_telegram_id=customer.telegram_id,
        message_id=801,
        sent_at=sent_at,
    )
    return order, quote, deposit, final, original, original_send


def deliver_confirmed_revision(
    settings, order, revision, manager, telegram, *, label
):
    revised_bytes = paper_archive(label.encode())
    revised = register_delivery_archive(
        order.pk,
        content=revised_bytes,
        filename="revised.zip",
        expected_version=order.version,
        actor=manager,
        correlation_key=f"archive-{label}",
        revision=revision,
    )
    order.refresh_from_db()
    revisions.mark_revision_ready(
        revision.pk,
        reviewed_version=order.version,
        actor=manager,
        correlation_key=f"ready-{label}",
    )
    from outbox.models import OutboxWork

    release = OutboxWork.objects.get(
        effect_key=f"release:{order.reference}:v{order.version}"
    )
    completed = process_outbox_work(
        release.id,
        telegram=telegram,
        now=NOW,
    )
    assert completed.status == "completed"
    revision.refresh_from_db()
    assert revision.status == "delivered"
    return revised, revised_bytes


@pytest.mark.django_db
def test_free_and_paid_revisions_preserve_history_and_never_start_another_free_month(
    settings, tmp_path, monkeypatch
):
    settings.PRIVATE_DOCUMENT_ROOT = tmp_path / "private-documents"
    monkeypatch.setattr(
        "access.views.require_channel_membership", lambda _telegram_id: None
    )
    monkeypatch.setattr(
        "outbox.worker.require_channel_membership", lambda _telegram_id: None
    )
    now = {"value": FREE_SUBMIT_AT}
    monkeypatch.setattr(clock, "now", lambda: now["value"])
    monkeypatch.setattr("payments.services.clock_now", lambda: now["value"])
    manager = get_user_model().objects.create_user(
        username="revision-free-paid-manager-105005",
        password="unused-password",
        is_staff=True,
        is_superuser=True,
    )
    inviter = make_customer(105006, "دعوت‌کننده")
    customer = make_customer(105005)
    factory = APIRequestFactory()

    free_order, free_quote, free_deposit, free_final, free_original, free_send = (
        seed_order(settings, customer, "revision-free-history-105005", FIRST_SEND_AT)
    )
    reward = Reward.objects.create(
        inviter=inviter,
        order=free_order,
        obligation=free_final,
        credits=100,
    )
    free_submit = post_update(
        factory,
        customer.telegram_id,
        {
            "kind": "callback",
            "text": f"revision:submit:{free_order.reference}",
            "revision_text": "درخواست اصلاحیه رایگان",
        },
        "spec10-05-free-submit",
    )
    assert free_submit.status_code == 200, free_submit.data
    assert free_submit.data["eligibility"] == "free"
    free_revision = Revision.objects.get(order=free_order)
    RevisionVersion.objects.get(revision=free_revision, version=1)
    now["value"] = CONFIRM_AT
    confirmed = revisions.confirm_revision(
        free_revision.pk,
        reviewed_version=1,
        actor=manager,
        correlation_key="spec10-05-free-confirm",
    )
    assert confirmed.status == "confirmed"
    free_order.refresh_from_db()
    snapshot_order = (
        free_order.state,
        free_order.version,
        free_order.accepted_at,
        free_order.due_at,
        free_order.revision_confirmed_at,
        free_order.revision_due_at,
    )
    snapshot_quote = (free_quote.option, free_quote.total, free_quote.duration)
    snapshot_obligations = list(
        PaymentObligation.objects.filter(quote=free_quote)
        .order_by("kind")
        .values_list("kind", "amount", "status")
    )
    snapshot_reward = (reward.inviter_id, reward.order_id, reward.obligation_id, reward.credits)
    snapshot_versions = list(
        RevisionVersion.objects.filter(revision=free_revision)
        .order_by("version")
        .values_list("version", "request_text", "submitted_at")
    )
    now["value"] = NOW
    free_telegram = RecordingTelegram(SEND_AT, 910)
    _, free_revised_bytes = deliver_confirmed_revision(
        settings,
        free_order,
        free_revision,
        manager,
        free_telegram,
        label="free-delivered",
    )
    free_order.refresh_from_db()
    free_quote.refresh_from_db()
    reward.refresh_from_db()
    free_send.refresh_from_db()
    assert (
        free_order.state,
        free_order.version,
        free_order.accepted_at,
        free_order.due_at,
        free_order.revision_confirmed_at,
        free_order.revision_due_at,
    ) == (snapshot_order[0], 3, *snapshot_order[2:])
    assert (free_quote.option, free_quote.total, free_quote.duration) == snapshot_quote
    assert (
        list(
            PaymentObligation.objects.filter(quote=free_quote)
            .order_by("kind")
            .values_list("kind", "amount", "status")
        )
        == snapshot_obligations
    )
    assert (
        reward.inviter_id,
        reward.order_id,
        reward.obligation_id,
        reward.credits,
    ) == snapshot_reward
    assert Reward.objects.filter(order=free_order).count() == 1
    assert DeliverySend.objects.filter(order=free_order).count() == 2
    assert (free_send.message_id, free_send.sent_at) == (801, FIRST_SEND_AT)
    first_send = first_confirmed_original_delivery(free_order)
    assert first_send.pk == free_send.pk
    assert first_send.message_id == 801
    assert first_send.sent_at == FIRST_SEND_AT
    assert (
        list(
            RevisionVersion.objects.filter(revision=free_revision)
            .order_by("version")
            .values_list("version", "request_text", "submitted_at")
        )
        == snapshot_versions
    )
    assert (
        free_revision.eligibility,
        free_revision.fee,
        free_revision.status,
        free_revision.submitted_at,
    ) == ("free", 0, "delivered", FREE_SUBMIT_AT)

    now["value"] = FREE_SECOND_SUBMIT_AT
    free_second = post_update(
        factory,
        customer.telegram_id,
        {
            "kind": "callback",
            "text": f"revision:submit:{free_order.reference}",
            "revision_text": "درخواست دوم در ماه اصلی",
        },
        "spec10-05-free-second",
    )
    assert free_second.status_code == 200, free_second.data
    assert free_second.data["eligibility"] == "paid"
    assert free_second.data["fee"] == 350
    assert free_second.data["status"] == "awaiting_fee"
    free_second_revision = Revision.objects.get(
        order=free_order, status="awaiting_fee"
    )
    assert free_second_revision.eligibility == "paid"
    assert Revision.objects.filter(
        order=free_order, status__in=OPEN_REVISION_STATUSES
    ).count() == 1

    redelivery = retrieve_order_archive(
        customer,
        free_order.reference,
        free_original.reference,
        telegram=RecordingTelegram(SEND_AT, 920),
        now=NOW + datetime.timedelta(hours=1),
    )
    assert redelivery["status"] == "delivered"
    assert first_confirmed_original_delivery(free_order).pk == free_send.pk
    assert first_confirmed_original_delivery(free_order).sent_at == FIRST_SEND_AT

    paid_order, paid_quote, paid_deposit, paid_final, paid_original, paid_send = (
        seed_order(
            settings,
            customer,
            "revision-paid-history-105005",
            LATE_FIRST_SEND_AT,
        )
    )
    now["value"] = PAID_SUBMIT_AT
    paid_submit = post_update(
        factory,
        customer.telegram_id,
        {
            "kind": "callback",
            "text": f"revision:submit:{paid_order.reference}",
            "revision_text": "درخواست اصلاحیه پرداختی",
        },
        "spec10-05-paid-submit",
    )
    assert paid_submit.status_code == 200, paid_submit.data
    assert paid_submit.data["eligibility"] == "paid"
    assert paid_submit.data["fee"] == 350
    paid_revision = Revision.objects.get(order=paid_order)
    assert paid_revision.status == "awaiting_fee"

    checkout = post_update(
        factory,
        customer.telegram_id,
        {
            "kind": "callback",
            "text": f"pay:revision_fee:{paid_revision.reference}",
        },
    )
    assert checkout.status_code == 200, checkout.data
    payload = checkout.data["invoice"]["payload"]
    approved = post_update(
        factory,
        customer.telegram_id,
        {
            "kind": "pre_checkout_query",
            "id": "pre-revision-paid-105005",
            "currency": "XTR",
            "total_amount": 350,
            "invoice_payload": payload,
        },
    )
    assert approved.status_code == 200
    settled = post_update(
        factory,
        customer.telegram_id,
        {
            "kind": "successful_payment",
            "currency": "XTR",
            "total_amount": 350,
            "invoice_payload": payload,
            "telegram_payment_charge_id": "charge-revision-paid-105005",
            "provider_payment_charge_id": "provider-revision-paid-105005",
        },
        "spec10-05-paid-settle",
    )
    assert settled.status_code == 200, settled.data
    paid_revision.refresh_from_db()
    assert paid_revision.status == "awaiting_confirmation"
    now["value"] = PAID_CONFIRM_AT
    revisions.confirm_revision(
        paid_revision.pk,
        reviewed_version=1,
        actor=manager,
        correlation_key="spec10-05-paid-confirm",
    )
    paid_order.refresh_from_db()
    paid_obligations_before = list(
        PaymentObligation.objects.filter(quote=paid_quote)
        .order_by("kind")
        .values_list("kind", "amount", "status")
    )
    paid_versions_before = list(
        RevisionVersion.objects.filter(revision=paid_revision)
        .order_by("version")
        .values_list("version", "request_text", "submitted_at")
    )
    now["value"] = NOW
    paid_telegram = RecordingTelegram(PAID_SEND_AT, 930)
    deliver_confirmed_revision(
        settings,
        paid_order,
        paid_revision,
        manager,
        paid_telegram,
        label="paid-delivered",
    )
    paid_revision.refresh_from_db()
    paid_order.refresh_from_db()
    assert paid_revision.status == "delivered"
    assert (
        paid_revision.eligibility,
        paid_revision.fee,
        paid_revision.submitted_at,
    ) == ("paid", 350, PAID_SUBMIT_AT)
    assert (
        list(
            PaymentObligation.objects.filter(quote=paid_quote)
            .order_by("kind")
            .values_list("kind", "amount", "status")
        )
        == paid_obligations_before
    )
    assert paid_obligations_before == [
        ("deposit", 200, "paid"),
        ("final_payment", 200, "paid"),
    ]
    assert (
        list(
            RevisionVersion.objects.filter(revision=paid_revision)
            .order_by("version")
            .values_list("version", "request_text", "submitted_at")
        )
        == paid_versions_before
    )
    assert first_confirmed_original_delivery(paid_order).sent_at == LATE_FIRST_SEND_AT
    assert not Revision.objects.filter(
        order=paid_order, eligibility="free"
    ).exists()

    now["value"] = PAID_SECOND_SUBMIT_AT
    paid_second = post_update(
        factory,
        customer.telegram_id,
        {
            "kind": "callback",
            "text": f"revision:submit:{paid_order.reference}",
            "revision_text": "درخواست پس از تحویل نسخه اصلاحی",
        },
        "spec10-05-paid-second",
    )
    assert paid_second.status_code == 200, paid_second.data
    assert paid_second.data["eligibility"] == "paid"
    assert paid_second.data["fee"] == 350
    assert (
        Revision.objects.get(order=paid_order, status="awaiting_fee").eligibility
        == "paid"
    )
