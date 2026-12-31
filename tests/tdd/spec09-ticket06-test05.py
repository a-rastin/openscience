import datetime
import hashlib

import pytest
from django.contrib.auth import get_user_model

from audit.models import ManagerAction
from access.models import Customer
from orders.delivery import (
    deliver_order_archive,
    first_confirmed_original_delivery,
    resend_delivery_attempt,
    retrieve_order_archive,
)
from orders.documents import register_delivery_archive
from orders.models import DeliveryAttempt, DeliverySend, FileReference, Order
from outbox.models import OutboxWork
from outbox.telegram import TelegramError
from outbox.worker import process_outbox_work
from payments.models import PaymentObligation
from quotes.models import Quote
from revisions.models import Revision

ARCHIVE_BYTES = b"PK\x03\x04ticket-06-archive-bytes"
REVISED_BYTES = b"PK\x03\x04ticket-06-revised-bytes"
NOW = datetime.datetime(2027, 1, 19, 9, 0, tzinfo=datetime.UTC)
RESEND_AT = datetime.datetime(2027, 1, 19, 10, 0, tzinfo=datetime.UTC)
REDELIVERY_AT = datetime.datetime(2027, 1, 19, 11, 0, tzinfo=datetime.UTC)
REVISED_AT = datetime.datetime(2027, 1, 19, 9, 30, tzinfo=datetime.UTC)


def make_zip(entries):
    import io
    import zipfile

    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as archive:
        for name, content in entries:
            info = zipfile.ZipInfo(name)
            info.external_attr = 0o100644 << 16
            archive.writestr(info, content)
    return buffer.getvalue()


def paper_archive(label=b"MAIN"):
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


class ScriptedTelegram:
    def __init__(self, script):
        self.script = list(script)
        self.uploads = []

    def send_document_bytes(self, chat_id, filename, content, *, caption=None):
        action = self.script.pop(0)
        if action == "ambiguous":
            raise TelegramError(
                "uncertain", ambiguous=True, reason="telegram_outcome_uncertain"
            )
        message_id, sent_at = action
        self.uploads.append((chat_id, filename, content, message_id, sent_at))
        return {
            "ok": True,
            "result": {
                "message_id": message_id,
                "date": int(sent_at.timestamp()),
            },
        }


def make_customer(telegram_id):
    return Customer.objects.create(
        telegram_id=telegram_id, display_name=f"مشتری {telegram_id}"
    )


def make_paid_order(customer, reference):
    order = Order.objects.create(
        customer=customer,
        reference=reference,
        title="Redelivery order",
        researcher_name="Researcher",
        offering="paper",
        state="paid_awaiting_delivery",
        intake_completed=True,
        version=1,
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


def make_archive(settings, order, reference, content):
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
        version=order.version,
    )


def member_ok(_telegram_id):
    return None


@pytest.mark.django_db
def test_first_confirmed_original_resend_stays_eligibility_start_across_redelivery_and_revision(
    settings, tmp_path, monkeypatch
):
    settings.PRIVATE_DOCUMENT_ROOT = tmp_path / "private-documents"
    monkeypatch.setattr("outbox.worker.require_channel_membership", member_ok)
    customer = make_customer(990605)
    order = make_paid_order(customer, "eligibility-order-990605")
    document = make_archive(settings, order, "eligibility-doc-990605", ARCHIVE_BYTES)
    work = OutboxWork.objects.create(
        work_type="file_release",
        effect_key=f"release:{order.reference}:v{order.version}",
        target_version=order.version,
        payload={
            "order_reference": order.reference,
            "telegram_id": customer.telegram_id,
            "document_reference": document.reference,
        },
    )
    manager = get_user_model().objects.create_user(
        username="eligibility-manager-990605",
        password="unused",
        is_staff=True,
        is_superuser=True,
    )

    dropped = ScriptedTelegram(["ambiguous"])
    uncertain_work = process_outbox_work(work.id, telegram=dropped, now=NOW)
    assert uncertain_work.status == "uncertain"
    assert not DeliverySend.objects.exists()
    original_attempt = DeliveryAttempt.objects.get(order=order)
    assert original_attempt.status == "uncertain"
    assert original_attempt.message_id is None

    resend = ScriptedTelegram([(101, RESEND_AT)])
    resend_result = resend_delivery_attempt(
        original_attempt.pk,
        actor=manager,
        correlation_key="resend-eligibility-990605",
        telegram=resend,
        now=NOW + datetime.timedelta(minutes=30),
        membership_check=member_ok,
    )
    assert resend_result.send.message_id == 101
    assert resend_result.send.sent_at == RESEND_AT
    assert len(resend.uploads) == 1
    order.refresh_from_db()
    assert order.state == "delivered"
    assert ManagerAction.objects.filter(
        operation="resend_delivery_attempt",
        target_id=str(original_attempt.pk),
    ).count() == 1

    redelivery = ScriptedTelegram([(102, REDELIVERY_AT)])
    redelivery_result = retrieve_order_archive(
        customer,
        order.reference,
        document.reference,
        telegram=redelivery,
        now=NOW + datetime.timedelta(minutes=45),
    )
    assert redelivery_result["status"] == "delivered"
    assert len(redelivery.uploads) == 1
    assert redelivery.uploads[0][3] == 102

    attempts = list(
        DeliveryAttempt.objects.filter(order=order).order_by("id")
    )
    assert [(attempt.status, attempt.kind) for attempt in attempts] == [
        ("uncertain", "initial"),
        ("confirmed", "resend"),
        ("confirmed", "redelivery"),
    ]
    assert [(attempt.message_id, attempt.sent_at) for attempt in attempts] == [
        (None, None),
        (101, RESEND_AT),
        (102, REDELIVERY_AT),
    ]
    sends = list(DeliverySend.objects.filter(order=order).order_by("id"))
    assert [(send.message_id, send.sent_at) for send in sends] == [
        (101, RESEND_AT),
        (102, REDELIVERY_AT),
    ]
    first = first_confirmed_original_delivery(order)
    assert first.pk == sends[0].pk
    assert first.message_id == 101
    assert first.sent_at == RESEND_AT

    revision = Revision.objects.create(
        order=order,
        reference="revision-eligibility-990605",
        fee=0,
        status="confirmed",
    )
    revised_document = register_delivery_archive(
        order.pk,
        content=paper_archive(b"REVISED"),
        filename="revised.zip",
        expected_version=order.version,
        actor=manager,
        correlation_key="revised-eligibility-990605",
        revision=revision,
    )
    order.refresh_from_db()
    revised_telegram = ScriptedTelegram([(200, REVISED_AT)])
    deliver_order_archive(
        order_reference=order.reference,
        document_reference=revised_document.reference,
        target_version=order.version,
        recipient_telegram_id=customer.telegram_id,
        work=None,
        telegram=revised_telegram,
        now=NOW + datetime.timedelta(minutes=50),
        membership_check=member_ok,
        kind="initial",
    )
    assert revised_telegram.uploads[0][3] == 200
    assert DeliverySend.objects.filter(order=order).count() == 3
    assert DeliveryAttempt.objects.filter(order=order).count() == 4
    unchanged = first_confirmed_original_delivery(order)
    assert unchanged.pk == first.pk
    assert unchanged.message_id == 101
    assert unchanged.sent_at == RESEND_AT
