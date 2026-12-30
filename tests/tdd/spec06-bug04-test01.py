import datetime
import json

import pytest

from access.membership import require_channel_membership
from access.models import Customer
from orders.models import FileReference, Order
from outbox.dispatch import lease_due_work
from outbox.models import OutboxWork
from outbox.worker import process_outbox_work

NOW = datetime.datetime(2027, 1, 4, 12, 0, tzinfo=datetime.UTC)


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


class MembershipResponse:
    def __init__(self, status):
        self.status = status

    def __enter__(self):
        return self

    def __exit__(self, *_args):
        return False

    def read(self):
        return json.dumps({"result": {"status": self.status}}).encode()


@pytest.mark.django_db
def test_missing_membership_waits_for_rejoin_and_reactivates_the_original_release(
    monkeypatch,
):
    membership = {"status": "left"}

    def urlopen(_request, timeout=None):
        return MembershipResponse(membership["status"])

    monkeypatch.setattr(
        "access.membership.urllib.request.urlopen",
        urlopen,
    )
    monkeypatch.setattr("outbox.clock.now", lambda: NOW)

    customer = Customer.objects.create(
        telegram_id=960841, display_name="مشتری 960841"
    )
    order = Order.objects.create(
        customer=customer,
        reference="opaque-order-960841",
        title="پروپوزال",
        researcher_name="پژوهشگر",
        offering="thesis_proposal",
        state="paid_awaiting_delivery",
        intake_completed=True,
        version=2,
    )
    FileReference.objects.create(
        order=order,
        reference="archive-960841",
        purpose="archive",
        available=True,
    )
    work = OutboxWork.objects.create(
        work_type="file_release",
        effect_key=f"release:{order.reference}:v2",
        target_version=2,
        payload={
            "order_reference": order.reference,
            "telegram_id": customer.telegram_id,
            "document_reference": "archive-960841",
        },
    )
    telegram = RecordingTelegram()

    waiting = process_outbox_work(work.id, telegram=telegram, now=NOW)

    assert telegram.documents == []
    assert waiting.id == work.id
    assert waiting.effect_key == work.effect_key
    assert waiting.status == "waiting_for_membership"
    assert waiting.completed_at is None
    assert waiting.lease_expires_at is None
    assert waiting.claim_token is None

    membership["status"] = "member"
    require_channel_membership(customer.telegram_id)
    work.refresh_from_db()
    assert work.status == "pending"
    assert work.completed_at is None
    assert work.failure_reason == ""

    leased_ids, _policy = lease_due_work(now=NOW)
    assert work.id in leased_ids

    delivered = process_outbox_work(work.id, telegram=telegram, now=NOW)

    assert telegram.documents == [(customer.telegram_id, "archive-960841")]
    assert delivered.id == work.id
    assert delivered.effect_key == work.effect_key
    assert delivered.status == "completed"
    assert delivered.completed_at == NOW
    assert OutboxWork.objects.filter(work_type="file_release").count() == 1
