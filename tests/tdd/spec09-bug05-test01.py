import datetime
import hashlib
import io
import zipfile

import pytest
from django.contrib.auth import get_user_model

from access.membership import ChannelMembershipRequired
from access.models import Customer
from orders.delivery import (
    DeliveryWaitingForMembership,
    OrderFileNotFound,
    OrderFileUnavailable,
    retrieve_order_archive,
)
from orders.documents import register_delivery_archive
from orders.models import FileReference, Order
from orders.services import order_detail
from outbox.worker import process_outbox_work
from payments.models import PaymentObligation
from quotes.models import Quote
from revisions.models import Revision

ORIGINAL_BYTES = b"PK\x03\x04spec-09-bug-05-original-archive"
REVISED_BYTES = b"PK\x03\x04spec-09-bug-05-revised-archive"
NOW = datetime.datetime(2027, 3, 5, 9, 0, tzinfo=datetime.UTC)


class RecordingTelegram:
    def __init__(self, message_id=901):
        self.message_id = message_id
        self.uploads = []

    def send_document_bytes(self, chat_id, filename, content, *, caption=None):
        self.uploads.append((chat_id, filename, content, caption))
        return {
            "ok": True,
            "result": {
                "message_id": self.message_id,
                "date": int(NOW.timestamp()),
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


def paper_archive(label):
    docx = make_zip(
        [
            ("[Content_Types].xml", b"<Types/>"),
            ("word/document.xml", b"<w:document/>"),
        ]
    )
    return make_zip(
        [
            (
                "main.pdf",
                b"%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n"
                + label
                + b"\n%%EOF\n",
            ),
            ("main.docx", docx),
        ]
    )


def make_customer(telegram_id):
    return Customer.objects.create(
        telegram_id=telegram_id, display_name=f"مشتری {telegram_id}"
    )


def make_order(customer, reference, *, version=5):
    order = Order.objects.create(
        customer=customer,
        reference=reference,
        title="Retained archive order",
        researcher_name="Researcher",
        offering="paper",
        state="paid_awaiting_delivery",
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
        quote=quote, kind="final_payment", amount=200, status="paid"
    )
    return order


def make_archive(settings, order, reference, content, *, version):
    root = settings.PRIVATE_DOCUMENT_ROOT
    root.mkdir(parents=True, exist_ok=True)
    path = root / reference
    path.write_bytes(content)
    return FileReference.objects.create(
        order=order,
        reference=reference,
        purpose="archive",
        available=True,
        storage_path=str(path),
        checksum=hashlib.sha256(content).hexdigest(),
        size=len(content),
        version=version,
    )


def make_release_work(order, document, *, target_version):
    from outbox.models import OutboxWork

    return OutboxWork.objects.create(
        work_type="file_release",
        effect_key=f"release:{order.reference}:v{target_version}",
        target_version=target_version,
        payload={
            "order_reference": order.reference,
            "telegram_id": order.customer.telegram_id,
            "document_reference": document.reference,
        },
    )


def member_ok(_telegram_id):
    return None


@pytest.mark.django_db
def test_retained_original_archive_can_be_redelivered_and_offered_after_revision(
    settings, tmp_path, monkeypatch
):
    settings.PRIVATE_DOCUMENT_ROOT = tmp_path / "private-documents"
    membership = {"joined": True}

    def check_membership(_telegram_id):
        if not membership["joined"]:
            raise ChannelMembershipRequired("https://t.me/channel")
        return None

    monkeypatch.setattr(
        "outbox.worker.require_channel_membership", check_membership
    )
    customer = make_customer(990905)
    foreign = make_customer(990906)
    manager = get_user_model().objects.create_user(
        username="bug05-manager-990905",
        password="unused",
        is_staff=True,
        is_superuser=True,
    )
    order = make_order(customer, "retained-archive-990905", version=5)
    original = make_archive(
        settings, order, "retained-original-990905", ORIGINAL_BYTES, version=5
    )
    work = make_release_work(order, original, target_version=5)

    initial_telegram = RecordingTelegram(message_id=101)
    delivered = process_outbox_work(
        work.id, telegram=initial_telegram, now=NOW
    )
    assert delivered.status == "completed"
    assert initial_telegram.uploads[0][2] == ORIGINAL_BYTES

    revision = Revision.objects.create(
        order=order,
        reference="retained-revision-990905",
        fee=0,
        status="confirmed",
    )
    revised = register_delivery_archive(
        order.pk,
        content=paper_archive(b"REVISED"),
        filename="revised.zip",
        expected_version=5,
        actor=manager,
        correlation_key="register-revised-990905",
        revision=revision,
    )
    order.refresh_from_db()
    assert order.version == 6
    assert revised.version == 6

    detail = order_detail(customer, order.reference)
    retrieval_actions = [
        button["action"]
        for button in detail["buttons"]
        if button["action"].startswith("file:")
    ]
    assert retrieval_actions == [f"file:{original.pk}", f"file:{revised.pk}"]

    redelivery = RecordingTelegram(message_id=102)
    result = retrieve_order_archive(
        customer,
        order.reference,
        original.reference,
        telegram=redelivery,
        now=NOW + datetime.timedelta(minutes=5),
    )
    assert result["status"] == "delivered"
    assert redelivery.uploads == [
        (
            customer.telegram_id,
            f"{order.reference}.zip",
            ORIGINAL_BYTES,
            None,
        )
    ]

    with pytest.raises(OrderFileNotFound):
        retrieve_order_archive(
            foreign,
            order.reference,
            original.reference,
            telegram=RecordingTelegram(),
            now=NOW,
        )

    membership["joined"] = False
    with pytest.raises(DeliveryWaitingForMembership):
        retrieve_order_archive(
            customer,
            order.reference,
            original.reference,
            telegram=RecordingTelegram(),
            now=NOW,
        )
    membership["joined"] = True

    original_path = settings.PRIVATE_DOCUMENT_ROOT / original.reference
    original_path.write_bytes(b"PK\x03\x04tampered")
    with pytest.raises(OrderFileUnavailable):
        retrieve_order_archive(
            customer,
            order.reference,
            original.reference,
            telegram=RecordingTelegram(),
            now=NOW,
        )
    original_path.write_bytes(ORIGINAL_BYTES)

    from orders.models import DocumentDeletion

    DocumentDeletion.objects.create(
        file_reference=original,
        deleted_at=NOW,
        reason="Retention cleanup",
    )
    with pytest.raises(OrderFileUnavailable):
        retrieve_order_archive(
            customer,
            order.reference,
            original.reference,
            telegram=RecordingTelegram(),
            now=NOW,
        )
