import datetime

import pytest
from django.contrib.auth import get_user_model

from access.models import Customer
from audit.models import ManagerAction
from orders.documents import (
    MirrorRetryConflict,
    register_telegram_document,
    retry_document_mirror,
)
from orders.models import DocumentMirror, Order
from outbox.models import OutboxWork
from outbox.telegram import TelegramAdapter, TelegramError
from outbox.worker import process_outbox_work

PDF = b"%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\nMIRROR\n%%EOF\n"
NOW = datetime.datetime(2027, 3, 4, 9, 0, tzinfo=datetime.UTC)


class UploadingTelegram:
    def __init__(self, message_id, *, on_upload=None):
        self.message_id = message_id
        self.on_upload = on_upload
        self.uploads = []

    def send_document_bytes(self, chat_id, filename, content, *, caption=None):
        self.uploads.append((chat_id, filename, content, caption))
        if self.on_upload is not None:
            self.on_upload()
        return {
            "ok": True,
            "result": {
                "message_id": self.message_id,
                "date": int(NOW.timestamp()),
            },
        }


class FailingTelegram:
    def send_document_bytes(self, chat_id, filename, content, *, caption=None):
        raise TelegramError(
            "telegram server error",
            status_code=500,
            reason="telegram_server_error",
        )


def make_manager(username):
    return get_user_model().objects.create_user(
        username=username,
        password="unused",
        is_staff=True,
        is_superuser=True,
    )


def make_document_work(settings, tmp_path, monkeypatch, *, telegram_id, slug):
    settings.PRIVATE_DOCUMENT_ROOT = tmp_path / "private-documents"
    settings.STAFF_CHANNEL_ID = "-100staff"
    settings.PRIVATE_CHANNEL_ID = "-100staff"
    monkeypatch.setattr(
        TelegramAdapter,
        "download_file",
        lambda self, file_id, limit: (PDF, len(PDF)),
    )
    customer = Customer.objects.create(
        telegram_id=telegram_id, display_name=f"Customer {telegram_id}"
    )
    order = Order.objects.create(
        customer=customer,
        reference=f"bug04-order-{slug}",
        title="Mirror retry order",
        researcher_name="Researcher",
        offering="paper",
        state="accepted",
        intake_completed=True,
    )
    reference = register_telegram_document(
        order,
        "source",
        {
            "file_id": f"file-{slug}",
            "file_size": len(PDF),
            "file_name": "document.pdf",
        },
        retry_key=f"bug04-upload-{slug}",
    )
    work = OutboxWork.objects.get(payload__document_reference=reference)
    mirror = DocumentMirror.objects.get(work=work)
    return order, reference, work, mirror


@pytest.mark.django_db
def test_manager_retry_during_active_mirror_upload_is_rejected_without_duplicate(
    settings, tmp_path, monkeypatch
):
    monkeypatch.setattr("outbox.clock.now", lambda: NOW)
    _order, _reference, work, mirror = make_document_work(
        settings, tmp_path, monkeypatch, telegram_id=990904, slug="active"
    )
    manager = make_manager("bug04-active-manager")
    outcome = {}
    second = UploadingTelegram(1002)

    def retry_and_race_second_worker():
        try:
            retry_document_mirror(
                mirror.pk,
                actor=manager,
                correlation_key="bug04-active-retry",
            )
        except MirrorRetryConflict as error:
            outcome["retry_error"] = str(error)
        else:
            outcome["retry_succeeded"] = True
        process_outbox_work(work.pk, telegram=second, now=NOW)

    first = UploadingTelegram(1001, on_upload=retry_and_race_second_worker)
    completed = process_outbox_work(work.pk, telegram=first, now=NOW)

    assert "retry_succeeded" not in outcome
    assert outcome["retry_error"] == "mirror_active"
    assert len(first.uploads) == 1
    assert second.uploads == []
    completed.refresh_from_db()
    assert completed.status == "completed"
    assert completed.outcome["message_id"] == 1001
    mirror.refresh_from_db()
    assert mirror.channel_id == "-100staff"
    assert mirror.message_id == 1001
    assert mirror.sent_at == NOW
    assert ManagerAction.objects.filter(
        operation="retry_document_mirror"
    ).count() == 0


@pytest.mark.django_db
def test_manager_retry_rejects_fresh_work_and_rearms_recorded_failure(
    settings, tmp_path, monkeypatch
):
    monkeypatch.setattr("outbox.clock.now", lambda: NOW)
    _order, _reference, work, mirror = make_document_work(
        settings, tmp_path, monkeypatch, telegram_id=990905, slug="failed"
    )
    manager = make_manager("bug04-failed-manager")

    with pytest.raises(MirrorRetryConflict) as error:
        retry_document_mirror(
            mirror.pk,
            actor=manager,
            correlation_key="bug04-fresh-retry",
        )
    assert str(error.value) == "mirror_not_retryable"
    assert not ManagerAction.objects.filter(
        operation="retry_document_mirror"
    ).exists()

    failed = process_outbox_work(work.pk, telegram=FailingTelegram(), now=NOW)
    assert failed.status == "pending"
    assert failed.attempt_count == 1
    assert failed.failure_reason == "telegram_server_error"
    assert failed.lease_expires_at is None

    retried = retry_document_mirror(
        mirror.pk,
        actor=manager,
        correlation_key="bug04-failed-retry",
    )
    assert retried.pk == mirror.pk
    work.refresh_from_db()
    assert work.status == "pending"
    assert work.attempt_count == 0
    assert work.failure_reason == ""
    assert work.lease_expires_at is None
    assert work.claim_token is None
    audit = ManagerAction.objects.get(correlation_key="bug04-failed-retry")
    assert audit.before == {
        "status": "pending",
        "attempt_count": 1,
        "failure_reason": "telegram_server_error",
    }


@pytest.mark.django_db
def test_stale_worker_preserves_successful_mirror_evidence_after_losing_claim(
    settings, tmp_path, monkeypatch
):
    monkeypatch.setattr("outbox.clock.now", lambda: NOW)
    _order, _reference, work, mirror = make_document_work(
        settings, tmp_path, monkeypatch, telegram_id=990906, slug="stale"
    )

    def lose_claim():
        OutboxWork.objects.filter(pk=work.pk).update(
            claim_token="replacement-claim",
            lease_expires_at=NOW + datetime.timedelta(minutes=5),
        )

    telegram = UploadingTelegram(2002, on_upload=lose_claim)
    result = process_outbox_work(work.pk, telegram=telegram, now=NOW)

    assert len(telegram.uploads) == 1
    mirror.refresh_from_db()
    assert mirror.channel_id == "-100staff"
    assert mirror.message_id == 2002
    assert mirror.sent_at == NOW
    task = OutboxWork.objects.get(pk=result.pk)
    assert task.status == "pending"
    assert task.claim_token == "replacement-claim"
    assert task.outcome is None
    assert task.completed_at is None
