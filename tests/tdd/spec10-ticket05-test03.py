import datetime
import hashlib
import io
import os
import zipfile

import pytest

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "openscience.test_settings")

import django

django.setup()

from access.membership import ChannelMembershipRequired  # noqa: E402
from access.models import Customer  # noqa: E402
from django.contrib.auth import get_user_model  # noqa: E402

from orders.delivery import resend_delivery_attempt  # noqa: E402
from orders.documents import register_delivery_archive  # noqa: E402
from orders.models import (  # noqa: E402
    DeliveryAttempt,
    DeliverySend,
    DocumentDeletion,
    FileReference,
    Order,
)
from outbox import clock  # noqa: E402
from outbox.models import OutboxWork  # noqa: E402
from outbox.services import reactivate_waiting_releases  # noqa: E402
from outbox.telegram import TelegramError  # noqa: E402
from outbox.worker import process_outbox_work  # noqa: E402
from payments.models import PaymentObligation  # noqa: E402
from quotes.models import Quote  # noqa: E402
from revisions import services as revisions  # noqa: E402
from revisions.models import Revision  # noqa: E402

FIRST_SEND_AT = datetime.datetime(2026, 9, 20, 8, 30, tzinfo=datetime.UTC)
SUBMIT_AT = datetime.datetime(2026, 10, 1, 12, 0, tzinfo=datetime.UTC)
CONFIRM_AT = datetime.datetime(2027, 1, 1, 10, 0, tzinfo=datetime.UTC)
NOW = datetime.datetime(2027, 1, 3, 9, 0, tzinfo=datetime.UTC)
SEND_AT = datetime.datetime(2027, 1, 3, 10, 0, tzinfo=datetime.UTC)


class ScriptedTelegram:
    def __init__(self, script):
        self.script = list(script)
        self.uploads = []

    def send_document_bytes(self, chat_id, filename, content, *, caption=None):
        action = self.script.pop(0)
        if action == "ambiguous":
            raise TelegramError(
                "uncertain",
                ambiguous=True,
                reason="telegram_outcome_uncertain",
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


def seed_release(
    settings, customer, manager, suffix, *, revision_status="confirmed"
):
    order = Order.objects.create(
        customer=customer,
        reference=f"revision-checks-{suffix}",
        title="بررسی ارسال",
        researcher_name="پژوهشگر",
        offering="paper",
        state="delivered",
        intake_completed=True,
        version=2,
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
    original = FileReference.objects.create(
        order=order,
        reference=f"original-{suffix}",
        purpose="archive",
        available=True,
        version=2,
    )
    DeliverySend.objects.create(
        order=order,
        file_reference=original,
        version=2,
        recipient_telegram_id=customer.telegram_id,
        message_id=810,
        sent_at=FIRST_SEND_AT,
    )
    revision = Revision.objects.create(
        order=order,
        reference=f"rev-{suffix}",
        fee=350 if revision_status == "confirmed" else 0,
        status=revision_status,
        eligibility="paid" if revision_status == "confirmed" else "free",
        version=1,
        submitted_at=SUBMIT_AT,
        confirmed_at=CONFIRM_AT if revision_status == "confirmed" else None,
        due_at=(
            CONFIRM_AT + datetime.timedelta(hours=96)
            if revision_status == "confirmed"
            else None
        ),
    )
    revised_bytes = paper_archive(suffix.encode())
    if revision_status == "confirmed":
        revised = register_delivery_archive(
            order.pk,
            content=revised_bytes,
            filename="revised.zip",
            expected_version=2,
            actor=manager,
            correlation_key=f"archive-{suffix}",
            revision=revision,
        )
        order.refresh_from_db()
        revisions.mark_revision_ready(
            revision.pk,
            reviewed_version=order.version,
            actor=manager,
            correlation_key=f"ready-{suffix}",
        )
        release = OutboxWork.objects.get(
            effect_key=f"release:{order.reference}:v{order.version}"
        )
    else:
        root = settings.PRIVATE_DOCUMENT_ROOT
        root.mkdir(parents=True, exist_ok=True)
        reference = f"stale-archive-{suffix}"
        path = root / reference
        path.write_bytes(revised_bytes)
        order.version = 3
        order.save(update_fields=["version"])
        revised = FileReference.objects.create(
            order=order,
            reference=reference,
            purpose="archive",
            available=True,
            storage_path=str(path),
            checksum=hashlib.sha256(revised_bytes).hexdigest(),
            size=len(revised_bytes),
            version=3,
            revision=revision,
        )
        release = OutboxWork.objects.create(
            work_type="file_release",
            effect_key=f"release:{order.reference}:v3",
            target_version=3,
            payload={
                "order_reference": order.reference,
                "telegram_id": customer.telegram_id,
                "document_reference": reference,
            },
        )
    return order, revision, revised, release, revised_bytes


@pytest.mark.django_db
def test_revised_release_checks_block_departure_tamper_deletion_and_stale_revision_and_resend_recovers(
    settings, tmp_path, monkeypatch
):
    settings.PRIVATE_DOCUMENT_ROOT = tmp_path / "private-documents"
    manager = get_user_model().objects.create_user(
        username="revision-checks-manager-105003",
        password="unused-password",
        is_staff=True,
        is_superuser=True,
    )
    customer = make_customer(105003)
    mode = {"membership": "left"}

    def check_membership(_telegram_id):
        if mode["membership"] == "left":
            raise ChannelMembershipRequired("https://t.me/channel")

    monkeypatch.setattr(
        "outbox.worker.require_channel_membership", check_membership
    )
    now = {"value": NOW}
    monkeypatch.setattr(clock, "now", lambda: now["value"])

    order, revision, revised, release, revised_bytes = seed_release(
        settings, customer, manager, "departure"
    )
    departed = process_outbox_work(
        release.id, telegram=ScriptedTelegram([]), now=NOW
    )
    assert departed.status == "waiting_for_membership"
    assert departed.failure_reason == "channel_membership_required"
    revision.refresh_from_db()
    assert revision.status == "confirmed"
    assert not DeliverySend.objects.filter(
        order=order, file_reference=revised
    ).exists()
    assert not DeliveryAttempt.objects.filter(
        order=order, file_reference=revised
    ).exists()

    mode["membership"] = "member"
    reactivate_waiting_releases(
        customer.telegram_id, now=NOW + datetime.timedelta(minutes=1)
    )
    telegram = ScriptedTelegram([(901, SEND_AT)])
    delivered = process_outbox_work(
        release.id,
        telegram=telegram,
        now=NOW + datetime.timedelta(minutes=1),
    )
    assert delivered.status == "completed"
    assert telegram.uploads[0][0] == customer.telegram_id
    assert telegram.uploads[0][2] == revised_bytes
    send = DeliverySend.objects.get(order=order, file_reference=revised)
    assert send.version == 3
    assert send.recipient_telegram_id == customer.telegram_id
    assert send.message_id == 901
    assert send.sent_at == SEND_AT

    tampered_order, tampered_revision, tampered, tampered_release, _ = (
        seed_release(settings, customer, manager, "tampered")
    )
    (settings.PRIVATE_DOCUMENT_ROOT / tampered.reference).write_bytes(
        b"PK\x03\x04tampered-after-ready"
    )
    tampered_result = process_outbox_work(
        tampered_release.id, telegram=ScriptedTelegram([]), now=NOW
    )
    assert tampered_result.status == "skipped"
    assert tampered_result.outcome["reason"] == "release_archive_unavailable"
    tampered_revision.refresh_from_db()
    assert tampered_revision.status == "confirmed"
    assert not DeliverySend.objects.filter(
        order=tampered_order, file_reference=tampered
    ).exists()
    assert not DeliveryAttempt.objects.filter(
        order=tampered_order, file_reference=tampered
    ).exists()

    deleted_order, deleted_revision, deleted, deleted_release, _ = (
        seed_release(settings, customer, manager, "deleted")
    )
    DocumentDeletion.objects.create(
        file_reference=deleted,
        deleted_at=NOW,
        reason="retention",
    )
    deleted_result = process_outbox_work(
        deleted_release.id, telegram=ScriptedTelegram([]), now=NOW
    )
    assert deleted_result.status == "skipped"
    assert deleted_result.outcome["reason"] == "document_deleted"
    deleted_revision.refresh_from_db()
    assert deleted_revision.status == "confirmed"
    assert not DeliverySend.objects.filter(
        order=deleted_order, file_reference=deleted
    ).exists()

    unknown_order, unknown_revision, unknown_doc, unknown_release, unknown_bytes = (
        seed_release(settings, customer, manager, "unknown")
    )
    uncertain = process_outbox_work(
        unknown_release.id,
        telegram=ScriptedTelegram(["ambiguous"]),
        now=NOW,
    )
    assert uncertain.status == "uncertain"
    uncertain_attempt = DeliveryAttempt.objects.get(
        order=unknown_order, file_reference=unknown_doc
    )
    assert uncertain_attempt.status == "uncertain"
    assert uncertain_attempt.message_id is None
    unknown_revision.refresh_from_db()
    assert unknown_revision.status == "confirmed"
    assert not DeliverySend.objects.filter(
        order=unknown_order, file_reference=unknown_doc
    ).exists()

    replay_work = process_outbox_work(
        unknown_release.id,
        telegram=ScriptedTelegram([]),
        now=NOW + datetime.timedelta(minutes=1),
    )
    assert replay_work.status == "uncertain"
    assert DeliveryAttempt.objects.filter(
        order=unknown_order, file_reference=unknown_doc
    ).count() == 1

    resend_telegram = ScriptedTelegram([(902, SEND_AT)])
    resend = resend_delivery_attempt(
        uncertain_attempt.pk,
        actor=manager,
        correlation_key="spec10-05-resend-unknown",
        telegram=resend_telegram,
        now=NOW + datetime.timedelta(minutes=2),
        membership_check=lambda _telegram_id: None,
    )
    assert resend.send.version == 3
    assert resend.send.message_id == 902
    assert resend.send.recipient_telegram_id == customer.telegram_id
    assert resend.send.sent_at == SEND_AT
    assert resend_telegram.uploads[0][2] == unknown_bytes
    attempts = list(
        DeliveryAttempt.objects.filter(
            order=unknown_order, file_reference=unknown_doc
        ).order_by("id")
    )
    assert [(attempt.status, attempt.kind) for attempt in attempts] == [
        ("uncertain", "initial"),
        ("confirmed", "resend"),
    ]
    unknown_release.refresh_from_db()
    assert unknown_release.status == "completed"

    stale_order, stale_revision, stale_doc, stale_release, _ = seed_release(
        settings,
        customer,
        manager,
        "stale-revision",
        revision_status="awaiting_confirmation",
    )
    stale_telegram = ScriptedTelegram([(903, SEND_AT)])
    stale_result = process_outbox_work(
        stale_release.id,
        telegram=stale_telegram,
        now=NOW,
    )
    assert stale_result.status == "skipped"
    assert stale_result.outcome["reason"] == "release_ineligible"
    assert stale_telegram.uploads == []
    assert not DeliverySend.objects.filter(
        order=stale_order, file_reference=stale_doc
    ).exists()
    stale_revision.refresh_from_db()
    assert stale_revision.status == "awaiting_confirmation"
