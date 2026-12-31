import datetime
import struct
import zlib

import pytest
from django.contrib.auth import get_user_model
from django.test import Client
from django.urls import reverse

from access.models import Configuration, Customer
from audit.models import ManagerAction
from orders.documents import register_delivery_archive
from orders.models import DocumentMirror, FileReference, Order
from orders.services import (
    OrderReadinessUnavailable,
    mark_order_ready,
)
from outbox.models import OutboxWork
from outbox.telegram import TelegramError
from outbox.worker import process_outbox_work
from payments.services import (
    handle_precheckout,
    handle_successful_payment,
    start_final_payment,
)
from quotes.models import Quote
from referrals.models import Invitation, Reward
from payments.models import PaymentAttempt, PaymentObligation
from revisions.models import Revision
from wallet.models import WalletGrant, WalletLedgerEntry

NOW = datetime.datetime(2027, 1, 8, 10, 0, tzinfo=datetime.UTC)
PDF_MAIN = b"%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\nMAIN\n%%EOF\n"


def _crc32(content):
    return zlib.crc32(content) & 0xFFFFFFFF


def build_zip(entries):
    local_parts = []
    central_parts = []
    offset = 0
    for entry in entries:
        name = entry["name"].encode()
        raw = entry["content"]
        method = entry.get("method", 0)
        data = zlib.compress(raw)[2:-4] if method == 8 else raw
        crc = _crc32(raw)
        flags = entry.get("flags", 0) | 0x800
        local = struct.pack(
            "<IHHHHHIIIHH",
            0x04034B50,
            20,
            flags,
            method,
            0,
            0x21,
            crc,
            len(data),
            len(raw),
            len(name),
            0,
        )
        local_parts.extend([local, name, data])
        central = struct.pack(
            "<IHHHHHHIIIHHHHHII",
            0x02014B50,
            20,
            20,
            flags,
            method,
            0,
            0x21,
            crc,
            len(data),
            len(raw),
            len(name),
            0,
            0,
            0,
            0,
            entry.get("external_attr", 0),
            offset,
        )
        central_parts.extend([central, name])
        offset += 30 + len(name) + len(data)
    central_directory = b"".join(central_parts)
    end = struct.pack(
        "<IHHHHIIH",
        0x06054B50,
        0,
        0,
        len(entries),
        len(entries),
        len(central_directory),
        offset,
        0,
    )
    return b"".join([*local_parts, central_directory, end])


def make_docx():
    return build_zip(
        [
            {"name": "[Content_Types].xml", "content": b"<Types/>"},
            {"name": "word/document.xml", "content": b"<w:document/>"},
        ]
    )


def paper_archive(label=b"MAIN"):
    return build_zip(
        [
            {"name": "main.pdf", "content": PDF_MAIN.replace(b"MAIN", label)},
            {"name": "main.docx", "content": make_docx()},
        ]
    )


class RecordingTelegram:
    def __init__(self, fail=False):
        self.messages = []
        self.documents = []
        self.uploads = []
        self.fail = fail

    def send_message(self, chat_id, text):
        if self.fail:
            raise TelegramError("server error", reason="telegram_server_error")
        self.messages.append((chat_id, text))
        return {"ok": True, "result": {"message_id": len(self.messages)}}

    def send_document(self, chat_id, document):
        self.documents.append((chat_id, document))
        return {"ok": True, "result": {"message_id": 1}}

    def send_document_bytes(self, chat_id, filename, content, *, caption=None):
        if self.fail:
            raise TelegramError("server error", reason="telegram_server_error")
        self.uploads.append((chat_id, filename, content, caption))
        return {"ok": True, "result": {"message_id": 1}}

    def refund_stars(self, user_id, telegram_payment_charge_id):
        raise AssertionError("unexpected refund")


@pytest.fixture
def manager(db):
    return get_user_model().objects.create_user(
        username="readiness-manager",
        password="unused-password",
        is_staff=True,
        is_superuser=True,
    )


@pytest.fixture
def staff_only(db):
    return get_user_model().objects.create_user(
        username="readiness-staff",
        password="unused-password",
        is_staff=True,
        is_superuser=False,
    )


def make_order(customer, reference, *, state="accepted", version=1, total=400):
    order = Order.objects.create(
        customer=customer,
        reference=reference,
        title="Original files order",
        researcher_name="Researcher",
        offering="paper",
        state=state,
        intake_completed=True,
        version=version,
    )
    quote = Quote.objects.create(order=order, option="standard", total=total, duration=4)
    PaymentObligation.objects.create(
        quote=quote, kind="deposit", amount=(total + 1) // 2, status="paid"
    )
    PaymentObligation.objects.create(
        quote=quote, kind="final_payment", amount=total // 2, status="unpaid"
    )
    return order


@pytest.mark.django_db
def test_manager_readiness_guards_transition_notice_audit_and_mirror_independence(
    settings, tmp_path, manager, staff_only
):
    settings.PRIVATE_DOCUMENT_ROOT = tmp_path / "private-documents"
    settings.STAFF_CHANNEL_ID = "-100staff"
    customer = Customer.objects.create(
        telegram_id=990501, display_name="مشتری ۹۹۰۵۰۱"
    )
    order = make_order(customer, "ready-seam-990501")
    path = reverse("admin:orders_order_mark_ready", args=[order.pk])
    client = Client()
    assert client.get(path).status_code == 302
    staff_client = Client()
    staff_client.force_login(staff_only)
    assert staff_client.get(path).status_code == 403
    assert (
        staff_client.post(
            path,
            {
                "expected_version": "1",
                "correlation_key": "staff-denied-990501",
            },
        ).status_code
        == 403
    )

    client.force_login(manager)
    missing_page = client.get(path)
    assert missing_page.status_code == 200
    missing = client.post(
        path,
        {"expected_version": "1", "correlation_key": "missing-archive-990501"},
    )
    assert missing.status_code == 409
    assert b"No available original delivery archive" in missing.content

    archive_bytes = paper_archive()
    archive = register_delivery_archive(
        order.pk,
        content=archive_bytes,
        filename="delivery.zip",
        expected_version=1,
        actor=manager,
        correlation_key="archive-seam-990501",
    )
    order.refresh_from_db()
    assert order.version == 2
    assert archive.version == 2
    assert archive.revision_id is None

    mirror_work = OutboxWork.objects.get(
        work_type="document_mirror",
        payload__document_reference=archive.reference,
    )
    failing = RecordingTelegram(fail=True)
    failed_mirror = process_outbox_work(mirror_work.pk, telegram=failing, now=NOW)
    assert failed_mirror.status == "pending"
    assert failed_mirror.attempt_count == 1
    assert failed_mirror.failure_reason == "telegram_server_error"
    assert failed_mirror.completed_at is None

    stale = client.post(
        path,
        {"expected_version": "1", "correlation_key": "stale-ready-990501"},
    )
    assert stale.status_code == 409
    assert b"Latest version is 2" in stale.content
    order.refresh_from_db()
    assert order.state == "accepted"
    assert not ManagerAction.objects.filter(
        correlation_key__in=["staff-denied-990501", "missing-archive-990501", "stale-ready-990501"]
    ).exists()
    assert not OutboxWork.objects.filter(
        work_type="notification",
        payload__order_reference=order.reference,
    ).exists()

    config = Configuration.objects.get(pk=1)
    config.optional_notifications_enabled = False
    config.save(update_fields=["optional_notifications_enabled"])

    page = client.get(path)
    assert page.status_code == 200
    ready = client.post(
        path,
        {"expected_version": "2", "correlation_key": "mark-ready-990501"},
    )
    assert ready.status_code == 302
    order.refresh_from_db()
    assert order.state == "ready_for_final_payment"
    assert order.version == 2
    assert order.revision_confirmed_at is None
    assert order.revision_due_at is None
    notice = OutboxWork.objects.get(
        work_type="notification",
        payload__order_reference=order.reference,
    )
    assert notice.effect_key == f"notification:order_ready:{order.reference}"
    assert notice.status == "pending"
    assert notice.target_version == 2
    assert notice.payload["telegram_id"] == customer.telegram_id
    assert "آماده" in notice.payload["text"]
    assert "تسویه" in notice.payload["text"]
    replay = client.post(
        path,
        {"expected_version": "2", "correlation_key": "mark-ready-990501"},
    )
    assert replay.status_code == 302
    fresh = client.post(
        path,
        {"expected_version": "2", "correlation_key": "second-ready-990501"},
    )
    assert fresh.status_code == 409
    assert OutboxWork.objects.filter(
        work_type="notification",
        payload__order_reference=order.reference,
    ).count() == 1
    audit = ManagerAction.objects.get(correlation_key="mark-ready-990501")
    assert audit.operation == "mark_order_ready"
    assert audit.before["version"] == 2
    assert audit.after["archive_reference"] == archive.reference
    assert "Original files order" not in str(audit.before)
    assert "Original files order" not in str(audit.after)

    telegram = RecordingTelegram()
    delivered = process_outbox_work(notice.pk, telegram=telegram, now=NOW)
    assert delivered.status == "completed"
    assert len(telegram.messages) == 1
    assert telegram.messages[0][0] == customer.telegram_id
    assert order.reference in telegram.messages[0][1]
    assert telegram.documents == []
    assert not OutboxWork.objects.filter(
        work_type="file_release",
        payload__order_reference=order.reference,
    ).exists()


@pytest.mark.django_db
def test_readiness_rolls_back_on_notice_enqueue_failure_and_retries_notice(
    settings, tmp_path, monkeypatch, manager
):
    settings.PRIVATE_DOCUMENT_ROOT = tmp_path / "private-documents"
    customer = Customer.objects.create(
        telegram_id=990502, display_name="مشتری ۹۹۰۵۰۲"
    )
    order = make_order(customer, "rollback-seam-990502")
    register_delivery_archive(
        order.pk,
        content=paper_archive(),
        filename="delivery.zip",
        expected_version=1,
        actor=manager,
        correlation_key="archive-seam-990502",
    )
    order.refresh_from_db()

    def fail_notice(**_kwargs):
        raise RuntimeError("injected notice failure")

    with monkeypatch.context() as patch:
        patch.setattr("orders.services.commit_obligation", fail_notice)
        with pytest.raises(RuntimeError, match="injected notice failure"):
            mark_order_ready(
                order.pk,
                reviewed_version=2,
                actor=manager,
                correlation_key="rollback-ready-990502",
            )
    order.refresh_from_db()
    assert order.state == "accepted"
    assert not ManagerAction.objects.filter(
        correlation_key="rollback-ready-990502"
    ).exists()
    assert not OutboxWork.objects.filter(
        work_type="notification",
        payload__order_reference=order.reference,
    ).exists()

    ready = mark_order_ready(
        order.pk,
        reviewed_version=2,
        actor=manager,
        correlation_key="rollback-ready-990502",
    )
    assert ready.state == "ready_for_final_payment"
    notice = OutboxWork.objects.get(
        work_type="notification",
        payload__order_reference=order.reference,
    )
    outage = RecordingTelegram(fail=True)
    retried = process_outbox_work(notice.pk, telegram=outage, now=NOW)
    assert retried.status == "pending"
    assert retried.attempt_count == 1
    assert retried.completed_at is None
    telegram = RecordingTelegram()
    delivered = process_outbox_work(
        notice.pk,
        telegram=telegram,
        now=retried.next_retry_at + datetime.timedelta(seconds=1),
    )
    assert delivered.status == "completed"
    assert len(telegram.messages) == 1


@pytest.mark.django_db
def test_stars_and_wallet_settlements_release_original_archive_and_revision_reopens_nothing(
    settings, tmp_path, manager
):
    settings.PRIVATE_DOCUMENT_ROOT = tmp_path / "private-documents"
    customer = Customer.objects.create(
        telegram_id=990503, display_name="مشتری ۹۹۰۵۰۳"
    )
    inviter = Customer.objects.create(
        telegram_id=990504, display_name="دعوت‌کننده ۹۹۰۵۰۴"
    )
    Invitation.objects.create(inviter=inviter, invited=customer)
    stars_order = make_order(customer, "stars-seam-990503")
    stars_archive = register_delivery_archive(
        stars_order.pk,
        content=paper_archive(b"STARS"),
        filename="stars.zip",
        expected_version=1,
        actor=manager,
        correlation_key="stars-archive-990503",
    )
    stars_order.refresh_from_db()
    mark_order_ready(
        stars_order.pk,
        reviewed_version=2,
        actor=manager,
        correlation_key="stars-ready-990503",
    )
    started = start_final_payment(customer, stars_order.reference)
    assert started["view"] == "checkout"
    assert started["funding"] == {
        "amount_due": 200,
        "credit_applied": 0,
        "external_amount": 200,
    }
    payload = started["invoice"]["payload"]
    assert handle_precheckout(
        customer,
        {
            "id": "pre-stars-990503",
            "currency": "XTR",
            "total_amount": 200,
            "invoice_payload": payload,
        },
    ) == {"ok": True}
    stars_order.refresh_from_db()
    assert stars_order.state == "ready_for_final_payment"
    assert stars_order.revision_confirmed_at is None
    assert not OutboxWork.objects.filter(
        work_type="file_release",
        payload__order_reference=stars_order.reference,
    ).exists()

    evidence = {
        "currency": "XTR",
        "total_amount": 200,
        "invoice_payload": payload,
        "telegram_payment_charge_id": "charge-stars-990503",
        "provider_payment_charge_id": "provider-stars-990503",
    }
    settled = handle_successful_payment(customer, evidence)
    assert settled["view"] == "order_detail"
    replay = handle_successful_payment(customer, evidence)
    assert replay["view"] == "order_detail"
    stars_work = OutboxWork.objects.get(
        effect_key=f"release:{stars_order.reference}:v2"
    )
    assert stars_work.work_type == "file_release"
    assert stars_work.target_version == 2
    assert stars_work.payload["document_reference"] == stars_archive.reference
    stars_order.refresh_from_db()
    assert stars_order.state == "paid_awaiting_delivery"
    assert Reward.objects.filter(order=stars_order).count() == 1

    wallet_order = make_order(customer, "wallet-seam-990503")
    wallet_archive = register_delivery_archive(
        wallet_order.pk,
        content=paper_archive(b"WALLET"),
        filename="wallet.zip",
        expected_version=1,
        actor=manager,
        correlation_key="wallet-archive-990503",
    )
    wallet_order.refresh_from_db()
    mark_order_ready(
        wallet_order.pk,
        reviewed_version=2,
        actor=manager,
        correlation_key="wallet-ready-990503",
    )
    grant = WalletGrant.objects.create(
        customer=customer,
        source_reference="credit-wallet-990503",
        amount=200,
        offering_scope=[],
    )
    WalletLedgerEntry.objects.create(customer=customer, grant=grant, amount=200)
    wallet_settled = start_final_payment(customer, wallet_order.reference)
    assert wallet_settled["view"] == "order_detail"
    assert "invoice" not in wallet_settled
    wallet_replay = start_final_payment(customer, wallet_order.reference)
    assert wallet_replay["view"] == "order_detail"
    wallet_work = OutboxWork.objects.get(
        effect_key=f"release:{wallet_order.reference}:v2"
    )
    assert wallet_work.target_version == 2
    assert wallet_work.payload["document_reference"] == wallet_archive.reference
    wallet_order.refresh_from_db()
    assert wallet_order.state == "paid_awaiting_delivery"
    assert Reward.objects.count() == 2

    revision = Revision.objects.create(
        order=stars_order,
        reference="revision-seam-990503",
        fee=0,
        status="confirmed",
    )
    revised_archive = register_delivery_archive(
        stars_order.pk,
        content=paper_archive(b"REVISED"),
        filename="revision.zip",
        expected_version=2,
        actor=manager,
        correlation_key="revised-archive-990503",
        revision=revision,
    )
    assert revised_archive.revision_id == revision.pk
    stars_order.refresh_from_db()
    assert stars_order.state == "paid_awaiting_delivery"
    assert stars_order.version == 3
    with pytest.raises(OrderReadinessUnavailable):
        mark_order_ready(
            stars_order.pk,
            reviewed_version=3,
            actor=manager,
            correlation_key="reopen-ready-990503",
        )
    reopened = start_final_payment(customer, stars_order.reference)
    assert reopened["view"] == "order_detail"
    assert "invoice" not in reopened
    assert PaymentAttempt.objects.filter(
        obligation__quote__order=stars_order, purpose="final_payment"
    ).count() == 1
    assert OutboxWork.objects.filter(
        work_type="file_release",
        payload__order_reference=stars_order.reference,
    ).count() == 1
    assert OutboxWork.objects.filter(
        work_type="file_release",
        payload__order_reference=stars_order.reference,
    ).get().payload["document_reference"] == stars_archive.reference
    assert OutboxWork.objects.filter(
        work_type="notification",
        payload__order_reference=stars_order.reference,
    ).count() == 1
    assert Reward.objects.filter(order=stars_order).count() == 1
    assert Reward.objects.count() == 2
    assert not ManagerAction.objects.filter(
        correlation_key="reopen-ready-990503"
    ).exists()
