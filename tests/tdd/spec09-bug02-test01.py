import datetime
import hashlib

import pytest

from access.models import Customer
from orders.delivery import OrderFileSendPending, retrieve_order_archive
from orders.models import DeliveryAttempt, DeliverySend, FileReference, Order
from outbox.models import OutboxWork
from outbox.worker import process_outbox_work
from payments.models import PaymentObligation
from quotes.models import Quote

ARCHIVE_BYTES = b"PK\x03\x04spec-09-bug-02-archive-bytes"
NOW = datetime.datetime(2027, 3, 2, 9, 0, tzinfo=datetime.UTC)


class WorkerTerminated(BaseException):
    pass


class TerminatingTelegram:
    def __init__(self):
        self.uploads = []

    def send_document_bytes(self, chat_id, filename, content, *, caption=None):
        self.uploads.append((chat_id, filename, content))
        raise WorkerTerminated()


class RecordingTelegram:
    def __init__(self):
        self.uploads = []

    def send_document_bytes(self, chat_id, filename, content, *, caption=None):
        self.uploads.append((chat_id, filename, content))
        return {
            "ok": True,
            "result": {
                "message_id": 901,
                "date": int(NOW.timestamp()),
            },
        }


def make_customer(telegram_id):
    return Customer.objects.create(
        telegram_id=telegram_id, display_name=f"مشتری {telegram_id}"
    )


def make_order(customer, reference):
    order = Order.objects.create(
        customer=customer,
        reference=reference,
        title="Durable delivery attempt order",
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


def make_archive(settings, order, reference):
    root = settings.PRIVATE_DOCUMENT_ROOT
    root.mkdir(parents=True, exist_ok=True)
    path = root / reference
    path.write_bytes(ARCHIVE_BYTES)
    return FileReference.objects.create(
        order=order,
        reference=reference,
        purpose="archive",
        available=True,
        storage_path=str(path),
        checksum=hashlib.sha256(ARCHIVE_BYTES).hexdigest(),
        size=len(ARCHIVE_BYTES),
        version=order.version,
    )


def make_release_work(order, document):
    return OutboxWork.objects.create(
        work_type="file_release",
        effect_key=f"release:{order.reference}:v{order.version}",
        target_version=order.version,
        payload={
            "order_reference": order.reference,
            "telegram_id": order.customer.telegram_id,
            "document_reference": document.reference,
        },
    )


def member_ok(_telegram_id):
    return None


@pytest.mark.django_db
def test_worker_termination_after_telegram_accepts_keeps_in_flight_attempt_and_blocks_duplicate_send(
    settings, tmp_path, monkeypatch
):
    settings.PRIVATE_DOCUMENT_ROOT = tmp_path / "private-documents"
    monkeypatch.setattr("outbox.worker.require_channel_membership", member_ok)
    customer = make_customer(990902)
    order = make_order(customer, "durable-attempt-990902")
    document = make_archive(settings, order, "durable-doc-990902")
    work = make_release_work(order, document)

    terminating = TerminatingTelegram()
    with pytest.raises(WorkerTerminated):
        process_outbox_work(work.id, telegram=terminating, now=NOW)
    assert len(terminating.uploads) == 1

    attempts = list(DeliveryAttempt.objects.filter(order=order))
    assert len(attempts) == 1
    attempt = attempts[0]
    assert attempt.status == "in_flight"
    assert attempt.version == 1
    assert attempt.recipient_telegram_id == customer.telegram_id
    assert attempt.message_id is None
    assert attempt.sent_at is None
    assert not DeliverySend.objects.filter(order=order).exists()
    order.refresh_from_db()
    assert order.state == "paid_awaiting_delivery"

    replay_telegram = RecordingTelegram()
    recovered = process_outbox_work(
        work.id,
        telegram=replay_telegram,
        now=NOW
        + datetime.timedelta(seconds=settings.OUTBOX_LEASE_SECONDS + 60),
    )
    assert replay_telegram.uploads == []
    attempt.refresh_from_db()
    assert attempt.status == "uncertain"
    assert recovered.status == "uncertain"
    assert recovered.completed_at is None
    assert not DeliverySend.objects.filter(order=order).exists()

    with pytest.raises(OrderFileSendPending):
        retrieve_order_archive(
            customer,
            order.reference,
            document.reference,
            telegram=RecordingTelegram(),
            now=NOW + datetime.timedelta(hours=2),
        )
