import datetime
import hashlib
import json

import pytest
from django.contrib.auth import get_user_model

from access.membership import (
    ChannelMembershipRequired,
    MembershipCheckUnavailable,
)
from access.models import Customer
from audit.models import ManagerAction
from orders.delivery import (
    DeliveryMembershipUnavailable,
    DeliveryRejected,
    DeliveryResendConflict,
    DeliveryResendUnauthorized,
    DeliveryUncertain,
    DeliveryWaitingForMembership,
    OrderFileSendPending,
    OrderFileUnavailable,
    first_confirmed_original_delivery,
    resend_delivery_attempt,
    retrieve_order_archive,
)
from orders.models import DeliveryAttempt, DeliverySend, FileReference, Order
from outbox.models import OutboxWork
from outbox.telegram import TelegramError
from outbox.worker import process_outbox_work
from payments.models import PaymentObligation
from quotes.models import Quote

ARCHIVE_BYTES = b"PK\x03\x04ticket-06-seam-bytes"
NOW = datetime.datetime(2027, 1, 20, 9, 0, tzinfo=datetime.UTC)
SEND_AT = datetime.datetime(2027, 1, 20, 10, 0, tzinfo=datetime.UTC)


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


def make_order(customer, reference, *, state="paid_awaiting_delivery"):
    order = Order.objects.create(
        customer=customer,
        reference=reference,
        title="Delivery seam order",
        researcher_name="Researcher",
        offering="paper",
        state=state,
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


def make_archive(settings, order, reference, content=ARCHIVE_BYTES):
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
def test_lost_response_records_uncertain_attempt_and_replay_or_retrieval_never_resends(
    settings, tmp_path, monkeypatch
):
    settings.PRIVATE_DOCUMENT_ROOT = tmp_path / "private-documents"
    monkeypatch.setattr("outbox.worker.require_channel_membership", member_ok)
    customer = make_customer(990611)
    order = make_order(customer, "uncertain-replay-990611")
    document = make_archive(settings, order, "uncertain-doc-990611")
    work = make_release_work(order, document)

    dropped = ScriptedTelegram(["ambiguous"])
    uncertain = process_outbox_work(work.id, telegram=dropped, now=NOW)
    assert uncertain.status == "uncertain"
    assert uncertain.completed_at is None
    assert uncertain.lease_expires_at is None
    assert uncertain.claim_token is None
    attempt = DeliveryAttempt.objects.get(order=order)
    assert attempt.status == "uncertain"
    assert attempt.version == 1
    assert attempt.recipient_telegram_id == customer.telegram_id
    assert attempt.message_id is None
    assert attempt.sent_at is None
    assert attempt.outcome == {
        "state": "uncertain",
        "reason": "telegram_outcome_uncertain",
    }
    order.refresh_from_db()
    assert order.state == "paid_awaiting_delivery"
    assert order.revision_confirmed_at is None
    assert not DeliverySend.objects.exists()
    assert first_confirmed_original_delivery(order) is None

    with pytest.raises(OrderFileSendPending):
        retrieve_order_archive(
            customer,
            order.reference,
            document.reference,
            telegram=ScriptedTelegram([]),
            now=NOW + datetime.timedelta(minutes=1),
        )
    assert DeliveryAttempt.objects.filter(order=order).count() == 1

    OutboxWork.objects.filter(pk=work.pk).update(
        status="pending",
        claim_token="expired-worker",
        lease_expires_at=NOW - datetime.timedelta(minutes=1),
        next_retry_at=NOW,
    )
    replayed = process_outbox_work(
        work.id, telegram=ScriptedTelegram([]), now=NOW
    )
    assert replayed.status == "uncertain"
    assert replayed.completed_at is None
    assert DeliveryAttempt.objects.filter(order=order).count() == 1
    assert not DeliverySend.objects.exists()

    in_flight_order = make_order(customer, "stale-in-flight-990611")
    in_flight_document = make_archive(
        settings, in_flight_order, "stale-in-flight-doc-990611"
    )
    in_flight_work = make_release_work(in_flight_order, in_flight_document)
    stale = DeliveryAttempt.objects.create(
        order=in_flight_order,
        file_reference=in_flight_document,
        work=in_flight_work,
        version=in_flight_order.version,
        recipient_telegram_id=customer.telegram_id,
        status="in_flight",
        outcome={"state": "in_flight"},
    )
    recovered = process_outbox_work(
        in_flight_work.id, telegram=ScriptedTelegram([]), now=NOW
    )
    stale.refresh_from_db()
    assert stale.status == "uncertain"
    assert stale.message_id is None
    assert recovered.status == "uncertain"
    assert recovered.completed_at is None
    assert not DeliverySend.objects.filter(order=in_flight_order).exists()


@pytest.mark.django_db
def test_controlled_resend_denies_unauthorized_and_audits_one_confirmation(
    settings, tmp_path, monkeypatch
):
    settings.PRIVATE_DOCUMENT_ROOT = tmp_path / "private-documents"
    monkeypatch.setattr("outbox.worker.require_channel_membership", member_ok)
    customer = make_customer(990612)
    order = make_order(customer, "resend-seam-990612")
    document = make_archive(settings, order, "resend-doc-990612")
    work = make_release_work(order, document)
    process_outbox_work(
        work.id, telegram=ScriptedTelegram(["ambiguous"]), now=NOW
    )
    attempt = DeliveryAttempt.objects.get(order=order)

    outsider = get_user_model().objects.create_user(
        username="outsider-990612", password="unused"
    )
    with pytest.raises(DeliveryResendUnauthorized):
        resend_delivery_attempt(
            attempt.pk,
            actor=outsider,
            correlation_key="outsider-resend-990612",
            telegram=ScriptedTelegram([]),
            now=NOW,
            membership_check=member_ok,
        )
    assert DeliveryAttempt.objects.filter(order=order).count() == 1
    assert not ManagerAction.objects.filter(
        target_type="delivery_attempt"
    ).exists()

    manager = get_user_model().objects.create_user(
        username="resend-manager-990612",
        password="unused",
        is_staff=True,
        is_superuser=True,
    )
    telegram = ScriptedTelegram([(101, SEND_AT)])
    result = resend_delivery_attempt(
        attempt.pk,
        actor=manager,
        correlation_key="resend-ok-990612",
        telegram=telegram,
        now=NOW,
        membership_check=member_ok,
    )
    assert result.send.message_id == 101
    assert result.send.sent_at == SEND_AT
    assert len(telegram.uploads) == 1
    assert telegram.uploads[0][2] == ARCHIVE_BYTES
    attempts = list(
        DeliveryAttempt.objects.filter(order=order).order_by("id")
    )
    assert [(item.status, item.kind) for item in attempts] == [
        ("uncertain", "initial"),
        ("confirmed", "resend"),
    ]
    assert attempts[1].source_attempt_id == attempt.pk

    audit = ManagerAction.objects.get(
        target_type="delivery_attempt", target_id=str(attempt.pk)
    )
    assert audit.operation == "resend_delivery_attempt"
    assert audit.before["status"] == "uncertain"
    assert audit.after["status"] == "confirmed"
    assert audit.after["message_id"] == 101
    serialized = json.dumps({"before": audit.before, "after": audit.after})
    assert document.storage_path not in serialized
    assert document.checksum not in serialized
    assert "PK" not in serialized

    with pytest.raises(DeliveryResendConflict):
        resend_delivery_attempt(
            attempt.pk,
            actor=manager,
            correlation_key="resend-second-990612",
            telegram=ScriptedTelegram([]),
            now=NOW,
            membership_check=member_ok,
        )
    replay = resend_delivery_attempt(
        attempt.pk,
        actor=manager,
        correlation_key="resend-ok-990612",
        telegram=ScriptedTelegram([]),
        now=NOW,
        membership_check=member_ok,
    )
    assert replay.already_confirmed is True
    assert replay.send.message_id == 101
    assert ManagerAction.objects.filter(
        target_type="delivery_attempt", target_id=str(attempt.pk)
    ).count() == 1
    assert DeliveryAttempt.objects.filter(order=order).count() == 2
    assert first_confirmed_original_delivery(order).message_id == 101


@pytest.mark.django_db
def test_release_checks_repeat_before_resend_and_redelivery(
    settings, tmp_path, monkeypatch
):
    settings.PRIVATE_DOCUMENT_ROOT = tmp_path / "private-documents"
    customer = make_customer(990613)
    manager = get_user_model().objects.create_user(
        username="checks-manager-990613",
        password="unused",
        is_staff=True,
        is_superuser=True,
    )
    mode = {"membership": "member"}

    def check(_telegram_id):
        if mode["membership"] == "left":
            raise ChannelMembershipRequired("https://t.me/channel")
        if mode["membership"] == "unknown":
            raise MembershipCheckUnavailable()
        return None

    monkeypatch.setattr("outbox.worker.require_channel_membership", check)

    resend_order = make_order(customer, "checks-resend-990613")
    resend_doc = make_archive(settings, resend_order, "checks-resend-doc-990613")
    resend_work = make_release_work(resend_order, resend_doc)
    process_outbox_work(
        resend_work.id,
        telegram=ScriptedTelegram(["ambiguous"]),
        now=NOW,
    )
    attempt = DeliveryAttempt.objects.get(order=resend_order)
    path = settings.PRIVATE_DOCUMENT_ROOT / resend_doc.reference

    mode["membership"] = "left"
    with pytest.raises(DeliveryWaitingForMembership):
        resend_delivery_attempt(
            attempt.pk,
            actor=manager,
            correlation_key="left-resend-990613",
            telegram=ScriptedTelegram([]),
            now=NOW,
            membership_check=check,
        )
    mode["membership"] = "unknown"
    with pytest.raises(DeliveryMembershipUnavailable):
        resend_delivery_attempt(
            attempt.pk,
            actor=manager,
            correlation_key="unknown-resend-990613",
            telegram=ScriptedTelegram([]),
            now=NOW,
            membership_check=check,
        )
    mode["membership"] = "member"
    path.write_bytes(b"PK\x03\x04tampered")
    with pytest.raises(DeliveryRejected):
        resend_delivery_attempt(
            attempt.pk,
            actor=manager,
            correlation_key="tampered-resend-990613",
            telegram=ScriptedTelegram([]),
            now=NOW,
            membership_check=check,
        )
    path.unlink()
    with pytest.raises(DeliveryRejected):
        resend_delivery_attempt(
            attempt.pk,
            actor=manager,
            correlation_key="deleted-resend-990613",
            telegram=ScriptedTelegram([]),
            now=NOW,
            membership_check=check,
        )
    assert DeliveryAttempt.objects.filter(order=resend_order).count() == 1
    path.write_bytes(ARCHIVE_BYTES)
    resend_telegram = ScriptedTelegram([(101, SEND_AT)])
    resend_delivery_attempt(
        attempt.pk,
        actor=manager,
        correlation_key="restored-resend-990613",
        telegram=resend_telegram,
        now=NOW,
        membership_check=check,
    )
    assert resend_telegram.uploads[0][2] == ARCHIVE_BYTES

    delivery_order = make_order(customer, "checks-redelivery-990613")
    delivery_doc = make_archive(
        settings, delivery_order, "checks-redelivery-doc-990613"
    )
    delivery_work = make_release_work(delivery_order, delivery_doc)
    first_telegram = ScriptedTelegram([(101, SEND_AT)])
    process_outbox_work(delivery_work.id, telegram=first_telegram, now=NOW)
    delivery_path = (
        settings.PRIVATE_DOCUMENT_ROOT / delivery_doc.reference
    )
    delivery_path.write_bytes(b"PK\x03\x04tampered")
    with pytest.raises(OrderFileUnavailable):
        retrieve_order_archive(
            customer,
            delivery_order.reference,
            delivery_doc.reference,
            telegram=ScriptedTelegram([]),
            now=NOW,
        )
    delivery_path.unlink()
    with pytest.raises(OrderFileUnavailable):
        retrieve_order_archive(
            customer,
            delivery_order.reference,
            delivery_doc.reference,
            telegram=ScriptedTelegram([]),
            now=NOW,
        )
    delivery_path.write_bytes(ARCHIVE_BYTES)
    mode["membership"] = "left"
    with pytest.raises(DeliveryWaitingForMembership):
        retrieve_order_archive(
            customer,
            delivery_order.reference,
            delivery_doc.reference,
            telegram=ScriptedTelegram([]),
            now=NOW,
        )
    mode["membership"] = "member"
    redelivery_telegram = ScriptedTelegram(
        [(102, SEND_AT + datetime.timedelta(hours=1))]
    )
    result = retrieve_order_archive(
        customer,
        delivery_order.reference,
        delivery_doc.reference,
        telegram=redelivery_telegram,
        now=NOW + datetime.timedelta(minutes=10),
    )
    assert result["status"] == "delivered"
    assert redelivery_telegram.uploads[0][2] == ARCHIVE_BYTES
    assert DeliverySend.objects.filter(order=delivery_order).count() == 2
    assert DeliveryAttempt.objects.filter(order=delivery_order).count() == 2
