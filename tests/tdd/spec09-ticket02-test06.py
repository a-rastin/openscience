import datetime
from pathlib import Path

import pytest
from django.contrib.auth import get_user_model
from django.db import transaction
from django.test import Client
from django.urls import reverse

from access.models import Customer
from audit.models import ManagerAction
from orders.documents import (
    MirrorRetryConflict,
    register_telegram_document,
    retry_document_mirror,
)
from orders.models import DocumentMirror, FileReference, Order
from outbox.models import OutboxWork
from outbox.telegram import TelegramAdapter, TelegramError
from outbox.worker import process_outbox_work

PDF = b"%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\nONE\n%%EOF\n"
SECOND_PDF = b"%PDF-1.4\n2 0 obj\n<< /Type /Catalog >>\nendobj\nTWO\n%%EOF\n"
NOW = datetime.datetime(2027, 1, 4, 10, tzinfo=datetime.UTC)


class MirrorTelegram:
    def __init__(self, error=False):
        self.error = error
        self.uploads = []
        self.documents = []

    def send_document_bytes(self, chat_id, filename, content, *, caption=None):
        if self.error:
            raise TelegramError(
                "telegram server error",
                status_code=500,
                reason="telegram_server_error",
            )
        self.uploads.append((chat_id, filename, content, caption))
        return {"ok": True, "result": {"message_id": len(self.uploads)}}

    def send_document(self, chat_id, document):
        self.documents.append((chat_id, document))
        return {"ok": True, "result": {"message_id": 50}}


@pytest.fixture
def mirror_setup(settings, tmp_path, monkeypatch):
    settings.PRIVATE_DOCUMENT_ROOT = tmp_path / "private-documents"
    settings.STAFF_CHANNEL_ID = "-100staff"
    settings.PRIVATE_CHANNEL_ID = "-100staff"
    monkeypatch.setattr(
        TelegramAdapter,
        "download_file",
        lambda self, file_id, limit: (
            SECOND_PDF if file_id == "second" else PDF,
            len(SECOND_PDF if file_id == "second" else PDF),
        ),
    )
    customer = Customer.objects.create(
        telegram_id=990206, display_name="Secret Customer"
    )
    order = Order.objects.create(
        customer=customer,
        reference="mirror-pytest-order",
        title="Secret title",
        researcher_name="Secret researcher",
        state="paid_awaiting_delivery",
        offering="paper",
    )
    return customer, order


def _register(order, *, retry_key="mirror-key", purpose="source", version=1, file_id="first"):
    size = len(SECOND_PDF if file_id == "second" else PDF)
    return register_telegram_document(
        order,
        purpose,
        {"file_id": file_id, "file_size": size, "file_name": "secret.pdf"},
        retry_key=retry_key,
        version=version,
    )


@pytest.mark.django_db
def test_upload_commits_mirror_work_and_rollback_leaves_none(mirror_setup):
    _customer, order = mirror_setup
    with pytest.raises(RuntimeError):
        with transaction.atomic():
            _register(order, retry_key="rollback-mirror")
            assert OutboxWork.objects.filter(work_type="document_mirror").exists()
            raise RuntimeError("roll back registration")
    assert not FileReference.objects.filter(order=order).exists()
    assert not DocumentMirror.objects.filter(file_reference__order=order).exists()
    assert not OutboxWork.objects.filter(
        payload__order_reference=order.reference
    ).exists()

    reference = _register(order, retry_key="commit-mirror")
    work = OutboxWork.objects.get(
        work_type="document_mirror", payload__document_reference=reference
    )
    assert work.status == "pending"
    assert work.target_version == 1
    assert work.payload == {
        "order_reference": order.reference,
        "document_reference": reference,
        "version": 1,
        "purpose": "source",
    }
    mirror = DocumentMirror.objects.get(work=work)
    assert mirror.file_reference.reference == reference
    assert mirror.channel_id == ""
    assert mirror.message_id is None


@pytest.mark.django_db
def test_worker_sends_validated_bytes_records_reference_and_does_not_repeat(mirror_setup):
    _customer, order = mirror_setup
    first_ref = _register(order, retry_key="first-doc")
    second_ref = _register(
        order, retry_key="second-doc", purpose="comments", version=2, file_id="second"
    )
    first_work = OutboxWork.objects.get(payload__document_reference=first_ref)
    second_work = OutboxWork.objects.get(payload__document_reference=second_ref)
    assert first_work.effect_key != second_work.effect_key

    order.state = "accepted"
    order.version = 5
    order.save(update_fields=["state", "version"])

    telegram = MirrorTelegram()
    first = process_outbox_work(first_work.pk, telegram=telegram, now=NOW)
    assert first.status == "completed"
    assert len(telegram.uploads) == 1
    channel_id, _filename, content, caption = telegram.uploads[0]
    assert channel_id == "-100staff"
    assert content == PDF
    for forbidden in (
        "990206",
        "Secret Customer",
        order.reference,
        "Secret title",
        "Secret researcher",
        str(FileReference.objects.get(reference=first_ref).storage_path),
    ):
        assert forbidden not in caption

    replay = process_outbox_work(first_work.pk, telegram=telegram, now=NOW)
    assert replay.status == "completed"
    assert len(telegram.uploads) == 1
    first_mirror = DocumentMirror.objects.get(work=first_work)
    assert first_mirror.channel_id == "-100staff"
    assert first_mirror.message_id == 1
    assert first_mirror.sent_at is not None
    assert first_mirror.file_reference.version == 1

    second = process_outbox_work(second_work.pk, telegram=telegram, now=NOW)
    assert second.status == "completed"
    assert len(telegram.uploads) == 2
    assert telegram.uploads[1][2] == SECOND_PDF
    second_mirror = DocumentMirror.objects.get(work=second_work)
    assert second_mirror.file_reference.version == 2
    assert second_mirror.message_id == 2
    assert second_mirror.message_id != first_mirror.message_id
    order.refresh_from_db()
    assert order.state == "accepted"
    assert order.revision_confirmed_at is None
    assert order.revision_due_at is None
    assert not hasattr(order, "revisions") or not order.revisions.exists()
    assert telegram.documents == []


@pytest.mark.django_db
def test_exhausted_mirror_is_visible_and_manager_retry_is_audited(mirror_setup, settings):
    _customer, order = mirror_setup
    reference = _register(order, retry_key="exhaust-mirror")
    work = OutboxWork.objects.get(payload__document_reference=reference)
    mirror = DocumentMirror.objects.get(work=work)
    failing = MirrorTelegram(error=True)
    current = NOW
    for attempt in range(1, 4):
        result = process_outbox_work(work.pk, telegram=failing, now=current)
        assert result.attempt_count == attempt
        if attempt < 3:
            current = result.next_retry_at
    work.refresh_from_db()
    assert work.status == "exhausted"
    assert work.failure_reason == "telegram_server_error"
    assert mirror.file_reference.available is True

    manager = get_user_model().objects.create_user(
        username="mirror-manager", password="x", is_staff=True, is_superuser=True
    )
    staff = get_user_model().objects.create_user(
        username="mirror-staff", password="x", is_staff=True, is_superuser=False
    )
    retry_path = reverse("admin:orders_documentmirror_retry", args=[mirror.pk])
    client = Client()

    response = client.get(retry_path)
    assert response.status_code == 302
    client.force_login(staff)
    assert client.get(retry_path).status_code == 403
    assert client.post(retry_path, {"correlation_key": "unauth"}).status_code == 403

    client.force_login(manager)
    listing = client.get(reverse("admin:orders_documentmirror_changelist"))
    assert listing.status_code == 200
    html = listing.content.decode()
    assert order.reference in html
    assert "exhausted" in html
    assert "telegram_server_error" in html
    assert str(mirror.file_reference.storage_path) not in html
    page = client.get(retry_path)
    assert page.status_code == 200
    assert b"retry" in page.content

    response = client.post(retry_path, {"correlation_key": "mirror-retry-test"})
    assert response.status_code == 302
    work.refresh_from_db()
    assert work.status == "pending"
    assert work.attempt_count == 0
    assert work.failure_reason == ""
    assert work.completed_at is None
    audit = ManagerAction.objects.get(correlation_key="mirror-retry-test")
    assert audit.manager_id == manager.pk
    assert audit.target_type == "document_mirror"
    assert audit.target_id == str(mirror.pk)
    assert audit.operation == "retry_document_mirror"
    assert audit.before == {
        "status": "exhausted",
        "attempt_count": 3,
        "failure_reason": "telegram_server_error",
    }
    assert audit.after == {"status": "pending", "attempt_count": 0}
    serialized = str(audit.before) + str(audit.after)
    assert str(mirror.file_reference.storage_path) not in serialized
    assert "Secret" not in serialized

    telegram = MirrorTelegram()
    completed = process_outbox_work(work.pk, telegram=telegram, now=current)
    assert completed.status == "completed"
    assert len(telegram.uploads) == 1
    assert telegram.uploads[0][2] == PDF
    mirror.refresh_from_db()
    assert mirror.channel_id == "-100staff"
    assert mirror.message_id == completed.outcome["message_id"]

    response = client.post(retry_path, {"correlation_key": "mirror-retry-again"})
    assert response.status_code == 409
    assert b"completed" in response.content
    work.refresh_from_db()
    assert work.status == "completed"
    replay = process_outbox_work(work.pk, telegram=telegram, now=current)
    assert replay.status == "completed"
    assert len(telegram.uploads) == 1
    assert ManagerAction.objects.filter(operation="retry_document_mirror").count() == 1


@pytest.mark.django_db
def test_unavailable_documents_send_nothing_and_failure_keeps_order_eligible(mirror_setup):
    _customer, order = mirror_setup
    withdrawn_ref = _register(order, retry_key="withdrawn", purpose="source")
    withdrawn_file = FileReference.objects.get(reference=withdrawn_ref)
    withdrawn_file.available = False
    withdrawn_file.save(update_fields=["available"])
    withdrawn_work = OutboxWork.objects.get(payload__document_reference=withdrawn_ref)
    telegram = MirrorTelegram()
    skipped = process_outbox_work(withdrawn_work.pk, telegram=telegram, now=NOW)
    assert skipped.status == "skipped"
    assert skipped.outcome == {
        "state": "skipped",
        "reason": "document_unavailable",
    }
    assert telegram.uploads == []

    missing_ref = _register(order, retry_key="missing", purpose="comments", version=2)
    missing_file = FileReference.objects.get(reference=missing_ref)
    Path(missing_file.storage_path).unlink()
    missing_work = OutboxWork.objects.get(payload__document_reference=missing_ref)
    missing = process_outbox_work(missing_work.pk, telegram=telegram, now=NOW)
    assert missing.status == "skipped"
    assert missing.outcome["reason"] == "document_unavailable"
    assert telegram.uploads == []

    failing_ref = _register(order, retry_key="failed", purpose="comments", version=3)
    failing_work = OutboxWork.objects.get(payload__document_reference=failing_ref)
    current = NOW
    for _ in range(3):
        process_outbox_work(
            failing_work.pk, telegram=MirrorTelegram(error=True), now=current
        )
        failing_work.refresh_from_db()
        current = failing_work.next_retry_at
    assert failing_work.status == "exhausted"
    order.refresh_from_db()
    assert order.state == "paid_awaiting_delivery"
    assert order.revision_confirmed_at is None
    assert order.revision_due_at is None
    assert FileReference.objects.get(reference=failing_ref).available is True
