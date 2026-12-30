import datetime

import pytest

from access.models import Customer
from orders.models import FileReference, Order
from outbox.models import OutboxWork
from outbox.worker import process_outbox_work
from payments.models import (
    PaymentAttempt,
    PaymentObligation,
    PaymentReceipt,
)
from payments.services import (
    handle_precheckout,
    handle_successful_payment,
    start_final_payment,
)
from quotes.models import Quote
from wallet.models import WalletGrant, WalletLedgerEntry

NOW = datetime.datetime(2026, 12, 30, 12, 0, tzinfo=datetime.UTC)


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


def make_final_payment(telegram_id, *, version=5):
    customer = Customer.objects.create(
        telegram_id=telegram_id, display_name=f"مشتری {telegram_id}"
    )
    order = Order.objects.create(
        customer=customer,
        reference=f"opaque-order-{telegram_id}",
        title="پروپوزال",
        researcher_name="پژوهشگر",
        offering="thesis_proposal",
        state="ready_for_final_payment",
        intake_completed=True,
        version=version,
    )
    quote = Quote.objects.create(
        order=order, option="rush", total=850, duration=3
    )
    PaymentObligation.objects.create(
        quote=quote, kind="deposit", amount=425, status="paid"
    )
    PaymentObligation.objects.create(
        quote=quote, kind="final_payment", amount=425, status="unpaid"
    )
    archive = FileReference.objects.create(
        order=order,
        reference=f"archive-{telegram_id}",
        purpose="archive",
        available=True,
    )
    grant = WalletGrant.objects.create(
        customer=customer,
        source_reference=f"discount:bug03-{telegram_id}",
        amount=100,
        offering_scope=[],
    )
    WalletLedgerEntry.objects.create(
        customer=customer, grant=grant, amount=100
    )
    return customer, order, archive


@pytest.mark.django_db
def test_payment_is_preserved_and_surfaces_recoverable_delivery_when_bound_archive_becomes_unavailable(
    member_checks,
):
    customer, order, archive = make_final_payment(960832)
    started = start_final_payment(customer, order.reference)
    attempt = PaymentAttempt.objects.get(customer=customer)
    payload = started["invoice"]["payload"]
    approved = handle_precheckout(
        customer,
        {
            "id": "pre-960832",
            "currency": "XTR",
            "total_amount": 325,
            "invoice_payload": payload,
        },
    )
    assert approved == {"ok": True}

    archive.available = False
    archive.save(update_fields=["available"])
    newer = FileReference.objects.create(
        order=order,
        reference="archive-newer-960832",
        purpose="archive",
        available=True,
    )

    result = handle_successful_payment(
        customer,
        {
            "kind": "successful_payment",
            "currency": "XTR",
            "total_amount": 325,
            "invoice_payload": payload,
            "telegram_payment_charge_id": "charge-960832",
            "provider_payment_charge_id": "provider-960832",
        },
    )
    assert result["view"] == "order_detail"

    attempt.refresh_from_db()
    order.refresh_from_db()
    assert attempt.status == "settled"
    assert order.state == "paid_awaiting_delivery"
    assert PaymentReceipt.objects.filter(
        telegram_payment_charge_id="charge-960832"
    ).exists()
    obligation = PaymentObligation.objects.get(
        quote__order=order, kind="final_payment"
    )
    assert obligation.status == "paid"

    work = OutboxWork.objects.get(
        effect_key=f"release:{order.reference}:v{order.version}"
    )
    assert work.work_type == "file_release"
    assert work.status == "pending"
    assert work.completed_at is None
    assert work.failure_reason == "release_archive_unavailable"
    assert work.payload["document_reference"] == archive.reference
    assert work.payload["document_reference"] != newer.reference

    telegram = RecordingTelegram()
    deferred = process_outbox_work(work.id, telegram=telegram, now=NOW)
    assert telegram.documents == []
    assert deferred.status == "pending"
    assert deferred.completed_at is None
    assert deferred.failure_reason == "release_archive_unavailable"
    assert deferred.attempt_count == 1

    archive.available = True
    archive.save(update_fields=["available"])
    recovered = process_outbox_work(
        work.id,
        telegram=telegram,
        now=deferred.next_retry_at + datetime.timedelta(seconds=1),
    )
    assert telegram.documents == [(customer.telegram_id, archive.reference)]
    assert recovered.status == "completed"
    assert recovered.failure_reason == ""
    assert member_checks == [customer.telegram_id]
