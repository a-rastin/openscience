import datetime
import hashlib

import pytest

from access.models import Customer
from orders.models import FileReference, Order
from outbox.models import OutboxWork
from outbox.worker import process_outbox_work

NOW = datetime.datetime(2027, 1, 3, 10, 0, tzinfo=datetime.UTC)


class RecordingTelegram:
    def __init__(self):
        self.documents = []
        self.uploads = []

    def send_document_bytes(self, chat_id, filename, content, *, caption=None):
        self.uploads.append((chat_id, filename, content, caption))
        return {"ok": True, "result": {"message_id": 1, "date": 1800000000}}

    def send_message(self, chat_id, text):
        raise AssertionError("unexpected message send")

    def refund_stars(self, user_id, telegram_payment_charge_id):
        raise AssertionError("unexpected refund")


@pytest.fixture
def member_checks(monkeypatch):
    checked = []

    def require_channel_membership(telegram_id):
        checked.append(telegram_id)

    monkeypatch.setattr(
        "outbox.worker.require_channel_membership",
        require_channel_membership,
    )
    return checked


@pytest.mark.django_db
def test_file_release_rejects_payload_recipient_that_is_not_the_order_customer(
    member_checks,
):
    customer = Customer.objects.create(telegram_id=850601)
    order = Order.objects.create(
        customer=customer,
        reference="order-850601",
        title="عنوان 850601",
        state="paid_awaiting_delivery",
        version=1,
    )
    FileReference.objects.create(order=order, reference="doc-850601")
    work = OutboxWork.objects.create(
        work_type="file_release",
        effect_key="release:850601",
        target_version=1,
        payload={
            "order_reference": order.reference,
            "telegram_id": 850609,
            "document_reference": "doc-850601",
        },
    )
    telegram = RecordingTelegram()

    result = process_outbox_work(work.id, telegram=telegram, now=NOW)

    assert telegram.documents == []
    assert member_checks == []
    assert result.status == "skipped"
    assert result.outcome == {
        "state": "skipped",
        "reason": "release_ineligible",
    }
    assert result.completed_at == NOW


@pytest.mark.django_db
def test_file_release_rejects_document_owned_by_another_order(member_checks):
    customer = Customer.objects.create(telegram_id=850602)
    order = Order.objects.create(
        customer=customer,
        reference="order-850602",
        title="عنوان 850602",
        state="paid_awaiting_delivery",
        version=1,
    )
    other_order = Order.objects.create(
        customer=customer,
        reference="order-850602-other",
        title="عنوان دیگر 850602",
        state="delivered",
        version=1,
    )
    FileReference.objects.create(order=other_order, reference="doc-other-850602")
    work = OutboxWork.objects.create(
        work_type="file_release",
        effect_key="release:850602",
        target_version=1,
        payload={
            "order_reference": order.reference,
            "telegram_id": customer.telegram_id,
            "document_reference": "doc-other-850602",
        },
    )
    telegram = RecordingTelegram()

    result = process_outbox_work(work.id, telegram=telegram, now=NOW)

    assert telegram.documents == []
    assert member_checks == []
    assert result.status == "skipped"
    assert result.outcome == {
        "state": "skipped",
        "reason": "release_ineligible",
    }
    assert result.completed_at == NOW


@pytest.mark.django_db
def test_file_release_sends_order_document_to_order_customer(
    settings, tmp_path, member_checks
):
    settings.PRIVATE_DOCUMENT_ROOT = tmp_path / "private-documents"
    settings.PRIVATE_DOCUMENT_ROOT.mkdir()
    content = b"%PDF-1.4\\narchive 850603\\n%%EOF\\n"
    customer = Customer.objects.create(telegram_id=850603)
    order = Order.objects.create(
        customer=customer,
        reference="order-850603",
        title="عنوان 850603",
        state="paid_awaiting_delivery",
        version=1,
    )
    path = settings.PRIVATE_DOCUMENT_ROOT / "doc-850603"
    path.write_bytes(content)
    FileReference.objects.create(
        order=order,
        reference="doc-850603",
        purpose="archive",
        storage_path=str(path),
        checksum=hashlib.sha256(content).hexdigest(),
        size=len(content),
    )
    work = OutboxWork.objects.create(
        work_type="file_release",
        effect_key="release:850603",
        target_version=1,
        payload={
            "order_reference": order.reference,
            "document_reference": "doc-850603",
        },
    )
    telegram = RecordingTelegram()

    result = process_outbox_work(work.id, telegram=telegram, now=NOW)

    assert telegram.uploads == [
        (customer.telegram_id, "order-850603.zip", content, None)
    ]
    assert member_checks == [customer.telegram_id]
    assert result.status == "completed"
    assert result.outcome["state"] == "succeeded"
    assert result.outcome["action"] == "send_document"
    assert result.outcome["message_id"] == 1
    assert result.outcome["sent_at"] == "2027-01-15T08:00:00+00:00"
    order.refresh_from_db()
    assert order.state == "delivered"
