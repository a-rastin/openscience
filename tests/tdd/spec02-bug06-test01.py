import datetime

import pytest

from access.models import Customer
from orders.models import FileReference, Order
from outbox.models import OutboxWork
from outbox.worker import process_outbox_work

NOW = datetime.datetime(2027, 1, 3, 10, 0, tzinfo=datetime.UTC)


class RecordingTelegram:
    def __init__(self):
        self.documents = []

    def send_document(self, chat_id, document):
        self.documents.append((chat_id, document))
        return {"message_id": 1}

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
def test_file_release_sends_order_document_to_order_customer(member_checks):
    customer = Customer.objects.create(telegram_id=850603)
    order = Order.objects.create(
        customer=customer,
        reference="order-850603",
        title="عنوان 850603",
        state="paid_awaiting_delivery",
        version=1,
    )
    FileReference.objects.create(order=order, reference="doc-850603")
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

    assert telegram.documents == [(customer.telegram_id, "doc-850603")]
    assert member_checks == [customer.telegram_id]
    assert result.status == "completed"
    assert result.outcome == {
        "state": "succeeded",
        "action": "send_document",
        "response": {"message_id": 1},
    }
