import datetime
import hashlib
import io
import zipfile

import pytest
from django.contrib.auth import get_user_model

from access.membership import (
    ChannelMembershipRequired,
    MembershipCheckUnavailable,
)
from access.models import Customer
from orders.delivery import (
    OrderFileNotFound,
    OrderFileUnavailable,
    deliver_order_archive,
    first_confirmed_original_delivery,
    retrieve_order_archive,
)
from orders.documents import register_delivery_archive
from orders.models import DeliverySend, FileReference, Order
from orders.services import order_detail
from outbox.models import OutboxWork
from outbox.services import reactivate_waiting_releases
from outbox.telegram import TelegramError
from outbox.worker import process_outbox_work
from payments.models import PaymentObligation
from quotes.models import Quote

NOW = datetime.datetime(2027, 1, 8, 12, 0, tzinfo=datetime.UTC)
TELEGRAM_AT = datetime.datetime(2027, 1, 8, 10, 0, tzinfo=datetime.UTC)
TELEGRAM_EPOCH = int(TELEGRAM_AT.timestamp())
ARCHIVE_BYTES = b"PK\x03\x04ticket-05-archive-bytes"


class RecordingTelegram:
    def __init__(self, *, fail_mode=None):
        self.uploads = []
        self.calls = 0
        self.fail_mode = fail_mode

    def send_document_bytes(self, chat_id, filename, content, *, caption=None):
        self.calls += 1
        if self.fail_mode == "rejected":
            raise TelegramError(
                "rejected", status_code=400, reason="telegram_rejected"
            )
        if self.fail_mode == "ambiguous":
            raise TelegramError(
                "uncertain", ambiguous=True, reason="telegram_outcome_uncertain"
            )
        self.uploads.append((chat_id, filename, content, caption))
        return {
            "ok": True,
            "result": {
                "message_id": 100 + len(self.uploads),
                "date": TELEGRAM_EPOCH,
            },
        }

    def send_message(self, chat_id, text):
        raise AssertionError("unexpected message send")

    def refund_stars(self, user_id, telegram_payment_charge_id):
        raise AssertionError("unexpected refund")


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


def make_customer(telegram_id):
    return Customer.objects.create(
        telegram_id=telegram_id, display_name=f"مشتری {telegram_id}"
    )


def make_paid_order(
    customer,
    reference,
    *,
    state="paid_awaiting_delivery",
    version=1,
    final_status="paid",
):
    order = Order.objects.create(
        customer=customer,
        reference=reference,
        title="Delivery order",
        researcher_name="Researcher",
        offering="paper",
        state=state,
        intake_completed=True,
        version=version,
    )
    quote = Quote.objects.create(
        order=order, option="standard", total=400, duration=4
    )
    PaymentObligation.objects.create(
        quote=quote, kind="deposit", amount=200, status="paid"
    )
    PaymentObligation.objects.create(
        quote=quote,
        kind="final_payment",
        amount=200,
        status=final_status,
    )
    return order


def make_archive(
    settings,
    order,
    reference="archive-doc",
    content=ARCHIVE_BYTES,
    *,
    purpose="archive",
    available=True,
    version=None,
    checksum=None,
    write=True,
):
    root = settings.PRIVATE_DOCUMENT_ROOT
    root.mkdir(parents=True, exist_ok=True)
    path = root / reference
    if write:
        path.write_bytes(content)
    return FileReference.objects.create(
        order=order,
        reference=reference,
        purpose=purpose,
        available=available,
        storage_path=str(path),
        checksum=(
            checksum
            if checksum is not None
            else hashlib.sha256(content).hexdigest()
        ),
        size=len(content),
        version=order.version if version is None else version,
    )


def make_release_work(order, document, *, effect_key, target_version=None, payload=None):
    return OutboxWork.objects.create(
        work_type="file_release",
        effect_key=effect_key,
        target_version=(
            order.version if target_version is None else target_version
        ),
        payload=payload
        or {
            "order_reference": order.reference,
            "telegram_id": order.customer.telegram_id,
            "document_reference": document.reference,
        },
    )


def member_ok(_telegram_id):
    return None


@pytest.mark.django_db
def test_confirmed_delivery_records_original_evidence_from_telegram_timestamp(
    settings, tmp_path, monkeypatch
):
    settings.PRIVATE_DOCUMENT_ROOT = tmp_path / "private-documents"
    customer = make_customer(990516)
    order = make_paid_order(customer, "delivery-evidence-990516")
    document = make_archive(settings, order)
    work = make_release_work(
        order,
        document,
        effect_key=f"release:{order.reference}:v{order.version}",
    )
    monkeypatch.setattr(
        "outbox.worker.require_channel_membership", member_ok
    )
    telegram = RecordingTelegram()

    completed = process_outbox_work(work.id, telegram=telegram, now=NOW)

    assert completed.status == "completed"
    assert completed.completed_at == NOW
    assert telegram.uploads == [
        (customer.telegram_id, f"{order.reference}.zip", ARCHIVE_BYTES, None)
    ]
    order.refresh_from_db()
    assert order.state == "delivered"
    assert order.version == 1
    send = DeliverySend.objects.get(order=order)
    assert send.version == 1
    assert send.recipient_telegram_id == customer.telegram_id
    assert send.message_id == 101
    assert send.sent_at == TELEGRAM_AT
    assert send.sent_at.tzinfo is datetime.UTC
    assert first_confirmed_original_delivery(order) == send
    assert completed.outcome["action"] == "send_document"
    assert completed.outcome["version"] == 1
    assert completed.outcome["recipient_telegram_id"] == customer.telegram_id
    assert completed.outcome["message_id"] == 101
    assert completed.outcome["sent_at"] == TELEGRAM_AT.isoformat()

    replay = process_outbox_work(
        work.id, telegram=telegram, now=NOW + datetime.timedelta(hours=1)
    )
    assert replay.status == "completed"
    assert replay.completed_at == NOW
    assert replay.outcome == completed.outcome
    assert telegram.uploads == [
        (customer.telegram_id, f"{order.reference}.zip", ARCHIVE_BYTES, None)
    ]
    assert DeliverySend.objects.filter(order=order).count() == 1
    assert DeliverySend.objects.get(pk=send.pk).sent_at == TELEGRAM_AT


@pytest.mark.django_db
def test_definite_failure_keeps_release_pending_without_evidence_and_retries(
    settings, tmp_path, monkeypatch
):
    settings.PRIVATE_DOCUMENT_ROOT = tmp_path / "private-documents"
    customer = make_customer(990517)
    order = make_paid_order(customer, "delivery-retry-990517")
    document = make_archive(settings, order)
    work = make_release_work(
        order,
        document,
        effect_key=f"release:{order.reference}:v{order.version}",
    )
    monkeypatch.setattr(
        "outbox.worker.require_channel_membership", member_ok
    )
    failing = RecordingTelegram(fail_mode="rejected")

    failed = process_outbox_work(work.id, telegram=failing, now=NOW)

    assert failed.status == "pending"
    assert failed.attempt_count == 1
    assert failed.completed_at is None
    assert failed.outcome is None
    assert failed.failure_reason == "telegram_rejected"
    assert failing.uploads == []
    assert not DeliverySend.objects.exists()
    order.refresh_from_db()
    assert order.state == "paid_awaiting_delivery"

    telegram = RecordingTelegram()
    retried = process_outbox_work(
        work.id,
        telegram=telegram,
        now=failed.next_retry_at + datetime.timedelta(seconds=1),
    )
    assert retried.status == "completed"
    assert telegram.uploads == [
        (customer.telegram_id, f"{order.reference}.zip", ARCHIVE_BYTES, None)
    ]
    order.refresh_from_db()
    assert order.state == "delivered"
    assert DeliverySend.objects.filter(order=order).count() == 1


@pytest.mark.django_db
def test_failed_staff_mirror_does_not_block_customer_delivery(
    settings, tmp_path, monkeypatch
):
    settings.PRIVATE_DOCUMENT_ROOT = tmp_path / "private-documents"
    settings.STAFF_CHANNEL_ID = "-100staff"
    manager = get_user_model().objects.create_user(
        username="delivery-mirror-manager",
        password="unused",
        is_staff=True,
        is_superuser=True,
    )
    customer = make_customer(990518)
    order = Order.objects.create(
        customer=customer,
        reference="delivery-mirror-990518",
        title="Mirror independent",
        researcher_name="Researcher",
        offering="paper",
        state="accepted",
        intake_completed=True,
        version=1,
    )
    archive_bytes = paper_archive()
    archive = register_delivery_archive(
        order.pk,
        content=archive_bytes,
        filename="delivery.zip",
        expected_version=1,
        actor=manager,
        correlation_key="mirror-archive-990518",
    )
    order.refresh_from_db()
    mirror_work = OutboxWork.objects.get(
        work_type="document_mirror",
        payload__document_reference=archive.reference,
    )
    failing = RecordingTelegram(fail_mode="rejected")
    current = NOW
    for _ in range(settings.OUTBOX_MAX_ATTEMPTS):
        mirror_work = process_outbox_work(
            mirror_work.id, telegram=failing, now=current
        )
        if mirror_work.status == "exhausted":
            break
        current = mirror_work.next_retry_at + datetime.timedelta(seconds=1)
    assert mirror_work.status == "exhausted"
    assert mirror_work.failure_reason == "telegram_rejected"

    order.state = "paid_awaiting_delivery"
    order.save(update_fields=["state"])
    release = make_release_work(
        order,
        archive,
        effect_key=f"release:{order.reference}:v{order.version}",
    )
    monkeypatch.setattr(
        "outbox.worker.require_channel_membership", member_ok
    )
    telegram = RecordingTelegram()
    delivered = process_outbox_work(release.id, telegram=telegram, now=NOW)

    assert delivered.status == "completed"
    assert telegram.uploads == [
        (customer.telegram_id, f"{order.reference}.zip", archive_bytes, None)
    ]
    order.refresh_from_db()
    assert order.state == "delivered"
    mirror_work.refresh_from_db()
    assert mirror_work.status == "exhausted"


@pytest.mark.django_db
def test_release_and_retrieval_reject_ineligible_and_tampered_targets(
    settings, tmp_path, monkeypatch
):
    settings.PRIVATE_DOCUMENT_ROOT = tmp_path / "private-documents"
    customer = make_customer(990519)
    foreign = make_customer(990520)
    monkeypatch.setattr(
        "outbox.worker.require_channel_membership", member_ok
    )
    telegram = RecordingTelegram()

    wrong_owner = make_paid_order(customer, "reject-owner-990519")
    wrong_owner_doc = make_archive(
        settings, wrong_owner, "reject-owner-doc"
    )
    work = make_release_work(
        wrong_owner,
        wrong_owner_doc,
        effect_key="reject:owner:990519",
        payload={
            "order_reference": wrong_owner.reference,
            "telegram_id": foreign.telegram_id,
            "document_reference": wrong_owner_doc.reference,
        },
    )
    result = process_outbox_work(work.id, telegram=telegram, now=NOW)
    assert result.status == "skipped"
    assert result.outcome["reason"] == "release_ineligible"

    wrong_order = make_paid_order(customer, "reject-order-a-990519")
    other_order = make_paid_order(customer, "reject-order-b-990519")
    other_doc = make_archive(settings, other_order, "reject-other-doc")
    work = make_release_work(
        wrong_order,
        other_doc,
        effect_key="reject:order:990519",
        payload={
            "order_reference": wrong_order.reference,
            "telegram_id": customer.telegram_id,
            "document_reference": other_doc.reference,
        },
    )
    result = process_outbox_work(work.id, telegram=telegram, now=NOW)
    assert result.status == "skipped"
    assert result.outcome["reason"] == "release_ineligible"

    wrong_version = make_paid_order(customer, "reject-version-990519")
    version_doc = make_archive(
        settings, wrong_version, "reject-version-doc"
    )
    work = make_release_work(
        wrong_version,
        version_doc,
        effect_key="reject:version:990519",
        target_version=2,
    )
    result = process_outbox_work(work.id, telegram=telegram, now=NOW)
    assert result.status == "skipped"
    assert result.outcome["reason"] == "target_version_changed"

    unpaid = make_paid_order(
        customer, "reject-unpaid-990519", final_status="unpaid"
    )
    unpaid_doc = make_archive(settings, unpaid, "reject-unpaid-doc")
    work = make_release_work(
        unpaid, unpaid_doc, effect_key="reject:unpaid:990519"
    )
    result = process_outbox_work(work.id, telegram=telegram, now=NOW)
    assert result.status == "skipped"
    assert result.outcome["reason"] == "release_ineligible"

    source = make_paid_order(customer, "reject-source-990519")
    source_doc = make_archive(
        settings, source, "reject-source-doc", purpose="source"
    )
    work = make_release_work(
        source, source_doc, effect_key="reject:source:990519"
    )
    result = process_outbox_work(work.id, telegram=telegram, now=NOW)
    assert result.status == "skipped"
    assert result.outcome["reason"] == "release_ineligible"

    unavailable = make_paid_order(customer, "reject-unavailable-990519")
    unavailable_doc = make_archive(
        settings, unavailable, "reject-unavailable-doc", available=False
    )
    work = make_release_work(
        unavailable,
        unavailable_doc,
        effect_key="reject:unavailable:990519",
    )
    result = process_outbox_work(work.id, telegram=telegram, now=NOW)
    assert result.status == "pending"
    assert result.failure_reason == "release_archive_unavailable"
    assert result.completed_at is None

    deleted = make_paid_order(customer, "reject-deleted-990519")
    deleted_doc = make_archive(
        settings, deleted, "reject-deleted-doc", write=False
    )
    work = make_release_work(
        deleted, deleted_doc, effect_key="reject:deleted:990519"
    )
    result = process_outbox_work(work.id, telegram=telegram, now=NOW)
    assert result.status == "skipped"
    assert result.outcome["reason"] == "release_archive_unavailable"

    tampered = make_paid_order(customer, "reject-tampered-990519")
    tampered_doc = make_archive(settings, tampered, "reject-tampered-doc")
    work = make_release_work(
        tampered, tampered_doc, effect_key="reject:tampered:990519"
    )
    (settings.PRIVATE_DOCUMENT_ROOT / tampered_doc.reference).write_bytes(
        b"PK\x03\x04tampered-after-queueing"
    )
    result = process_outbox_work(work.id, telegram=telegram, now=NOW)
    assert result.status == "skipped"
    assert result.outcome["reason"] == "release_archive_unavailable"

    assert telegram.uploads == []
    assert not DeliverySend.objects.exists()

    with pytest.raises(OrderFileNotFound):
        retrieve_order_archive(
            foreign,
            wrong_owner.reference,
            wrong_owner_doc.reference,
            telegram=telegram,
            now=NOW,
        )
    with pytest.raises(OrderFileUnavailable):
        retrieve_order_archive(
            customer, source.reference, source_doc.reference,
            telegram=telegram, now=NOW,
        )


@pytest.mark.django_db
def test_membership_departure_and_inconclusive_check_block_and_retry(
    settings, tmp_path, monkeypatch
):
    settings.PRIVATE_DOCUMENT_ROOT = tmp_path / "private-documents"
    settings.PUBLIC_CHANNEL_JOIN_URL = "https://t.me/test_channel"
    customer = make_customer(990521)
    order = make_paid_order(customer, "membership-order-990521")
    document = make_archive(settings, order)
    work = make_release_work(
        order,
        document,
        effect_key=f"release:{order.reference}:v{order.version}",
    )
    telegram = RecordingTelegram()
    mode = {"value": "left"}

    def check(_telegram_id):
        if mode["value"] == "left":
            raise ChannelMembershipRequired(settings.PUBLIC_CHANNEL_JOIN_URL)
        if mode["value"] == "unknown":
            raise MembershipCheckUnavailable()
        return None

    monkeypatch.setattr("outbox.worker.require_channel_membership", check)

    waiting = process_outbox_work(work.id, telegram=telegram, now=NOW)
    assert waiting.status == "waiting_for_membership"
    assert waiting.outcome is None
    assert waiting.completed_at is None
    assert waiting.failure_reason == "channel_membership_required"
    assert telegram.uploads == []
    order.refresh_from_db()
    assert order.state == "paid_awaiting_delivery"

    reactivate_waiting_releases(
        customer.telegram_id, now=NOW + datetime.timedelta(minutes=1)
    )
    work.refresh_from_db()
    assert work.status == "pending"
    mode["value"] = "unknown"
    retry_now = NOW + datetime.timedelta(minutes=1)
    retried = process_outbox_work(work.id, telegram=telegram, now=retry_now)
    assert retried.status == "pending"
    assert retried.attempt_count == 1
    assert retried.outcome is None
    assert retried.completed_at is None
    assert retried.failure_reason == "membership_check_unavailable"
    assert retried.next_retry_at > retry_now
    assert telegram.uploads == []

    mode["value"] = "member"
    delivered = process_outbox_work(
        work.id,
        telegram=telegram,
        now=retried.next_retry_at + datetime.timedelta(seconds=1),
    )
    assert delivered.status == "completed"
    assert telegram.uploads == [
        (customer.telegram_id, f"{order.reference}.zip", ARCHIVE_BYTES, None)
    ]
    order.refresh_from_db()
    assert order.state == "delivered"


@pytest.mark.django_db
def test_retrieval_sends_pending_version_once_and_order_detail_offers_it(
    settings, tmp_path, monkeypatch
):
    settings.PRIVATE_DOCUMENT_ROOT = tmp_path / "private-documents"
    customer = make_customer(990522)
    foreign = make_customer(990523)
    order = make_paid_order(customer, "retrieve-990522")
    document = make_archive(settings, order, "retrieve-doc-990522")
    work = make_release_work(
        order,
        document,
        effect_key=f"release:{order.reference}:v{order.version}",
    )
    monkeypatch.setattr(
        "outbox.worker.require_channel_membership", member_ok
    )
    telegram = RecordingTelegram()

    detail = order_detail(customer, order.reference)
    retrieval_buttons = [
        button
        for button in detail["buttons"]
        if button["action"].startswith("file:")
    ]
    assert retrieval_buttons == [
        {
            "text": "دریافت فایل",
            "action": f"file:{document.pk}",
        }
    ]
    assert 1 <= len(retrieval_buttons[0]["action"].encode("utf-8")) <= 64

    result = retrieve_order_archive(
        customer,
        order.reference,
        document.reference,
        telegram=telegram,
        now=NOW,
    )
    assert result["status"] == "delivered"
    assert telegram.uploads == [
        (customer.telegram_id, f"{order.reference}.zip", ARCHIVE_BYTES, None)
    ]
    work.refresh_from_db()
    assert work.status == "completed"
    order.refresh_from_db()
    assert order.state == "delivered"
    assert DeliverySend.objects.filter(order=order).count() == 1

    replay = retrieve_order_archive(
        customer,
        order.reference,
        document.reference,
        telegram=telegram,
        now=NOW + datetime.timedelta(minutes=1),
    )
    assert replay["status"] == "delivered"
    assert len(telegram.uploads) == 2
    assert DeliverySend.objects.filter(order=order).count() == 2

    with pytest.raises(OrderFileNotFound):
        retrieve_order_archive(
            foreign,
            order.reference,
            document.reference,
            telegram=telegram,
            now=NOW,
        )
