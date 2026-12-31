import datetime
import hashlib
import json

import pytest
from django.contrib.auth import get_user_model
from django.test import Client
from django.urls import reverse

from access.models import Customer
from audit.models import ManagerAction
from orders.delivery import (
    DeliveryRejected,
    OrderFileUnavailable,
    resend_delivery_attempt,
    retrieve_order_archive,
)
from orders.models import (
    DeletionCleanupTask,
    DeliveryAttempt,
    DeliverySend,
    DocumentDeletion,
    DocumentMirror,
    FileReference,
    Order,
    RetentionReview,
)
from orders.recovery import (
    deletion_recovery_issues,
    export_deletion_records,
    reapply_deletion_records,
)
from orders.retention import (
    RetentionUnauthorized,
    delete_retained_document,
    retry_deletion_cleanup,
    review_retention,
)
from outbox.models import OutboxWork
from outbox.telegram import TelegramError
from outbox.worker import process_outbox_work

NOW = datetime.datetime(2027, 2, 10, 9, 0, tzinfo=datetime.UTC)
ARCHIVE_BYTES = b"PK\x03\x04ticket-07-archive-bytes"
REVISED_BYTES = b"PK\x03\x04ticket-07-revised-bytes"


class DeletionTelegram:
    def __init__(self, delete_actions=None, sent_at=None):
        self.delete_actions = list(delete_actions or ["success"])
        self.delete_calls = 0
        self.deleted = []
        self.uploads = []
        self.sent_at = sent_at or NOW

    def _next_delete_action(self):
        if not self.delete_actions:
            return "success"
        if len(self.delete_actions) == 1:
            return self.delete_actions[0]
        return self.delete_actions.pop(0)

    def delete_message(self, chat_id, message_id):
        self.delete_calls += 1
        action = self._next_delete_action()
        if action == "timeout":
            raise TelegramError(
                "timeout",
                ambiguous=True,
                reason="telegram_outcome_uncertain",
            )
        if action == "denied":
            raise TelegramError(
                "denied",
                status_code=400,
                reason="telegram_rejected",
            )
        self.deleted.append((chat_id, message_id))
        return {"ok": True, "result": True}

    def send_document_bytes(self, chat_id, filename, content, *, caption=None):
        self.uploads.append((chat_id, filename, content, caption))
        return {
            "ok": True,
            "result": {
                "message_id": 900 + len(self.uploads),
                "date": int(self.sent_at.timestamp()),
            },
        }

    def send_message(self, chat_id, text):
        raise AssertionError("unexpected message")

    def refund_stars(self, user_id, telegram_payment_charge_id):
        raise AssertionError("unexpected refund")


def make_manager(username):
    return get_user_model().objects.create_user(
        username=username,
        password="unused",
        is_staff=True,
        is_superuser=True,
    )


def make_customer(telegram_id=990716):
    return Customer.objects.create(
        telegram_id=telegram_id, display_name=f"مشتری {telegram_id}"
    )


def make_order(customer, reference, *, state="delivered", version=2):
    return Order.objects.create(
        customer=customer,
        reference=reference,
        title="Retention seam order",
        researcher_name="Researcher",
        offering="paper",
        state=state,
        intake_completed=True,
        version=version,
    )


def make_document(settings, order, reference, content=ARCHIVE_BYTES, *, version=None):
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
        version=order.version if version is None else version,
    )


def make_mirror(document, *, message_id=None):
    work = OutboxWork.objects.create(
        work_type="document_mirror",
        status="completed" if message_id else "pending",
        effect_key=f"document_mirror:{document.reference}",
        target_version=document.version,
        payload={
            "order_reference": document.order.reference,
            "document_reference": document.reference,
            "version": document.version,
            "purpose": document.purpose,
        },
    )
    return DocumentMirror.objects.create(
        file_reference=document,
        work=work,
        channel_id="-100staff" if message_id else "",
        message_id=message_id,
    )


def make_release_work(order, document, *, effect_key=None, claim_token=None, lease=None):
    return OutboxWork.objects.create(
        work_type="file_release",
        status="pending",
        effect_key=effect_key or f"release:{order.reference}:v{order.version}",
        target_version=order.version,
        payload={
            "order_reference": order.reference,
            "telegram_id": order.customer.telegram_id,
            "document_reference": document.reference,
        },
        claim_token=claim_token,
        lease_expires_at=lease,
    )


def member_ok(_telegram_id):
    return None


@pytest.mark.django_db
def test_retention_review_and_manager_page_keep_versions_accessible(
    settings, tmp_path, monkeypatch
):
    settings.PRIVATE_DOCUMENT_ROOT = tmp_path / "private-documents"
    settings.STAFF_CHANNEL_ID = "-100staff"
    manager = make_manager("retention-review-manager-990716")
    customer = make_customer(990716)
    order = make_order(customer, "retention-review-990716", version=3)
    original = make_document(
        settings, order, "retention-original-990716", ARCHIVE_BYTES, version=2
    )
    revised = make_document(
        settings, order, "retention-revised-990716", REVISED_BYTES, version=3
    )
    make_mirror(original, message_id=501)

    client = Client()
    client.force_login(manager)
    page = client.get(reverse("admin:orders_retentionreview_changelist"))
    assert page.status_code == 200
    html = page.content.decode()
    assert order.reference in html
    assert "mirrored" in html
    assert "not copied" in html

    for moment in (
        NOW,
        NOW + datetime.timedelta(days=40),
        NOW + datetime.timedelta(days=80),
    ):
        monkeypatch.setattr("outbox.clock.now", lambda moment=moment: moment)
        response = client.post(reverse("admin:orders_retentionreview_run_review"))
        assert response.status_code == 302
    assert RetentionReview.objects.count() == 3
    original.refresh_from_db()
    revised.refresh_from_db()
    assert original.available is True
    assert revised.available is True
    assert not DocumentDeletion.objects.exists()
    assert ManagerAction.objects.filter(operation="review_retention").count() == 3

    direct = review_retention(
        now=NOW + datetime.timedelta(days=10), force=True
    )
    assert direct.items
    original.refresh_from_db()
    assert original.available is True


@pytest.mark.django_db
def test_deletion_rejects_unauthorized_and_commits_redacted_atomic_records(
    settings, tmp_path
):
    settings.PRIVATE_DOCUMENT_ROOT = tmp_path / "private-documents"
    settings.STAFF_CHANNEL_ID = "-100staff"
    manager = make_manager("deletion-manager-990717")
    outsider = get_user_model().objects.create_user(
        username="deletion-outsider-990717", password="unused"
    )
    customer = make_customer(990717)
    order = make_order(customer, "deletion-records-990717", version=2)
    target = make_document(settings, order, "deletion-target-990717")
    unrelated = make_document(
        settings, order, "deletion-unrelated-990717", REVISED_BYTES
    )
    mirror = make_mirror(target, message_id=601)
    release = make_release_work(order, target)
    unrelated_work = make_mirror(unrelated)

    with pytest.raises(RetentionUnauthorized):
        delete_retained_document(
            target.pk,
            actor=outsider,
            correlation_key="unauthorized-delete-990717",
            telegram=DeletionTelegram(),
            now=NOW,
        )
    assert not DocumentDeletion.objects.exists()
    assert not ManagerAction.objects.filter(
        operation="delete_retained_document"
    ).exists()

    telegram = DeletionTelegram()
    deletion = delete_retained_document(
        target.pk,
        actor=manager,
        correlation_key="delete-target-990717",
        reason="Retention cleanup",
        telegram=telegram,
        now=NOW,
    )
    target.refresh_from_db()
    unrelated.refresh_from_db()
    assert target.available is False
    assert unrelated.available is True
    assert deletion.file_reference_id == target.pk
    assert not (settings.PRIVATE_DOCUMENT_ROOT / target.reference).exists()
    assert telegram.deleted == [("-100staff", 601)]
    mirror.work.refresh_from_db()
    assert mirror.work.status == "completed"
    release.refresh_from_db()
    assert release.status == "skipped"
    assert release.outcome == {
        "state": "skipped",
        "reason": "document_deleted",
    }
    assert release.completed_at is not None
    unrelated_work.work.refresh_from_db()
    assert unrelated_work.work.status == "pending"
    assert unrelated_work.work.completed_at is None

    audit = ManagerAction.objects.get(correlation_key="delete-target-990717")
    assert audit.operation == "delete_retained_document"
    assert audit.target_type == "file_reference"
    assert audit.target_id == str(target.pk)
    serialized = json.dumps({"before": audit.before, "after": audit.after})
    assert target.storage_path not in serialized
    assert target.checksum not in serialized
    assert "Retention seam order" not in serialized

    replay = delete_retained_document(
        target.pk,
        actor=manager,
        correlation_key="delete-target-990717",
        reason="Retention cleanup",
        telegram=DeletionTelegram(),
        now=NOW,
    )
    assert replay.pk == deletion.pk
    repeated = delete_retained_document(
        target.pk,
        actor=manager,
        correlation_key="delete-target-again-990717",
        reason="Retention cleanup again",
        telegram=DeletionTelegram(),
        now=NOW,
    )
    assert repeated.pk == deletion.pk
    assert DocumentDeletion.objects.count() == 1
    assert ManagerAction.objects.filter(
        operation="delete_retained_document"
    ).count() == 1
    assert len(telegram.deleted) == 1

    client = Client()
    client.force_login(manager)
    download = client.get(
        reverse("admin:orders_retentionreview_download", args=[target.pk])
    )
    assert download.status_code == 404
    unrelated_download = client.get(
        reverse("admin:orders_retentionreview_download", args=[unrelated.pk])
    )
    assert unrelated_download.status_code == 200


@pytest.mark.django_db
def test_missing_cleanup_outcomes_stay_unresolved_and_retry(
    settings, tmp_path
):
    settings.PRIVATE_DOCUMENT_ROOT = tmp_path / "private-documents"
    settings.STAFF_CHANNEL_ID = "-100staff"
    manager = make_manager("cleanup-manager-990718")
    customer = make_customer(990718)
    order = make_order(customer, "cleanup-failures-990718", version=2)
    document = make_document(settings, order, "cleanup-document-990718")
    make_mirror(document, message_id=701)
    storage_path = settings.PRIVATE_DOCUMENT_ROOT / document.reference
    storage_path.unlink()
    storage_path.mkdir()

    telegram = DeletionTelegram(["success"])
    deletion = delete_retained_document(
        document.pk,
        actor=manager,
        correlation_key="delete-storage-failure-990718",
        telegram=telegram,
        now=NOW,
    )
    document.refresh_from_db()
    assert document.available is False
    private_task = DeletionCleanupTask.objects.get(
        deletion=deletion, target_type="private_bytes"
    )
    assert private_task.status == "unresolved"
    assert private_task.failure_reason == "storage_removal_failed"
    channel_task = DeletionCleanupTask.objects.get(
        deletion=deletion, target_type="channel_copy"
    )
    assert channel_task.status == "completed"
    assert telegram.deleted == [("-100staff", 701)]
    storage_path.rmdir()
    retried_private = retry_deletion_cleanup(
        deletion.pk,
        actor=manager,
        correlation_key="retry-private-990718",
        telegram=DeletionTelegram(["success"]),
        now=NOW,
    )
    private_task.refresh_from_db()
    assert private_task.status == "completed"
    assert retried_private.pk == deletion.pk

    timeout_doc = make_document(
        settings, order, "cleanup-timeout-990718", REVISED_BYTES
    )
    make_mirror(timeout_doc, message_id=702)
    retry_telegram = DeletionTelegram(["timeout", "denied", "success"])
    timeout_deletion = delete_retained_document(
        timeout_doc.pk,
        actor=manager,
        correlation_key="delete-timeout-990718",
        telegram=retry_telegram,
        now=NOW,
    )
    timeout_task = DeletionCleanupTask.objects.get(
        deletion=timeout_deletion, target_type="channel_copy"
    )
    assert timeout_task.status == "unresolved"
    assert timeout_task.failure_reason == "telegram_outcome_uncertain"
    assert retry_telegram.delete_calls == 1
    client = Client()
    client.force_login(manager)
    page = client.get(reverse("admin:orders_retentionreview_changelist"))
    assert page.status_code == 200
    html = page.content.decode()
    assert "unresolved" in html
    assert "telegram_outcome_uncertain" in html
    assert "recipients" in html

    retry_deletion_cleanup(
        timeout_deletion.pk,
        actor=manager,
        correlation_key="retry-timeout-denied-990718",
        telegram=retry_telegram,
        now=NOW,
    )
    timeout_task.refresh_from_db()
    assert timeout_task.status == "unresolved"
    assert timeout_task.failure_reason == "telegram_rejected"
    assert retry_telegram.delete_calls == 2
    retry_deletion_cleanup(
        timeout_deletion.pk,
        actor=manager,
        correlation_key="retry-timeout-success-990718",
        telegram=retry_telegram,
        now=NOW,
    )
    timeout_task.refresh_from_db()
    assert timeout_task.status == "completed"
    assert timeout_task.attempts == 3
    assert ("-100staff", 702) in retry_telegram.deleted
    retry_deletion_cleanup(
        timeout_deletion.pk,
        actor=manager,
        correlation_key="retry-timeout-complete-990718",
        telegram=retry_telegram,
        now=NOW,
    )
    assert retry_telegram.delete_calls == 3
    timeout_doc.refresh_from_db()
    assert timeout_doc.available is False


@pytest.mark.django_db
def test_deletion_race_denies_delivery_and_tracks_in_flight_channel_copy(
    settings, tmp_path, monkeypatch
):
    settings.PRIVATE_DOCUMENT_ROOT = tmp_path / "private-documents"
    settings.STAFF_CHANNEL_ID = "-100staff"
    monkeypatch.setattr("outbox.worker.require_channel_membership", member_ok)
    manager = make_manager("race-manager-990719")
    customer = make_customer(990719)
    order = make_order(
        customer, "delete-race-990719", state="paid_awaiting_delivery", version=2
    )
    target = make_document(settings, order, "delete-race-target-990719")
    target_mirror = make_mirror(target)
    leased_release = make_release_work(
        order,
        target,
        claim_token="leased-worker-990719",
        lease=NOW + datetime.timedelta(minutes=5),
    )
    attempt = DeliveryAttempt.objects.create(
        order=order,
        file_reference=target,
        work=leased_release,
        version=order.version,
        recipient_telegram_id=customer.telegram_id,
        status="uncertain",
        outcome={"state": "uncertain", "reason": "telegram_outcome_uncertain"},
    )

    deletion = delete_retained_document(
        target.pk,
        actor=manager,
        correlation_key="delete-race-target-990719",
        telegram=DeletionTelegram(),
        now=NOW,
    )
    worker_telegram = DeletionTelegram()
    for work_id in (target_mirror.work_id, leased_release.pk):
        result = process_outbox_work(work_id, telegram=worker_telegram, now=NOW)
        assert result.status == "skipped"
        assert result.outcome == {
            "state": "skipped",
            "reason": "document_deleted",
        }
    assert worker_telegram.uploads == []
    with pytest.raises(OrderFileUnavailable):
        retrieve_order_archive(
            customer,
            order.reference,
            target.reference,
            telegram=worker_telegram,
            now=NOW,
        )
    with pytest.raises(DeliveryRejected):
        resend_delivery_attempt(
            attempt.pk,
            actor=manager,
            correlation_key="resend-deleted-990719",
            telegram=worker_telegram,
            now=NOW,
            membership_check=member_ok,
        )
    assert DeliveryAttempt.objects.filter(order=order).count() == 1
    assert worker_telegram.uploads == []
    assert deletion.file_reference.available is False

    in_flight_doc = make_document(
        settings, order, "delete-inflight-990719", REVISED_BYTES
    )
    in_flight_mirror = make_mirror(in_flight_doc)
    deletion_holder = {}

    class InFlightTelegram(DeletionTelegram):
        def send_document_bytes(self, chat_id, filename, content, *, caption=None):
            deletion_holder["deletion"] = delete_retained_document(
                in_flight_doc.pk,
                actor=manager,
                correlation_key="delete-inflight-990719",
                telegram=DeletionTelegram(),
                now=NOW,
            )
            return {
                "ok": True,
                "result": {"message_id": 777, "date": int(NOW.timestamp())},
            }

    worker = process_outbox_work(
        in_flight_mirror.work_id, telegram=InFlightTelegram(), now=NOW
    )
    assert worker.status == "skipped"
    cleanup = DeletionCleanupTask.objects.get(
        deletion=deletion_holder["deletion"],
        target_type="channel_copy",
    )
    assert cleanup.message_id == 777
    assert cleanup.channel_id == "-100staff"
    assert cleanup.status == "pending"
    retry_telegram = DeletionTelegram()
    retry_deletion_cleanup(
        deletion_holder["deletion"].pk,
        actor=manager,
        correlation_key="retry-inflight-990719",
        telegram=retry_telegram,
        now=NOW,
    )
    cleanup.refresh_from_db()
    assert cleanup.status == "completed"
    assert retry_telegram.deleted == [("-100staff", 777)]


@pytest.mark.django_db
def test_restore_reapply_blocks_deleted_data_and_keeps_unrelated_retrievable(
    settings, tmp_path, monkeypatch
):
    settings.PRIVATE_DOCUMENT_ROOT = tmp_path / "private-documents"
    settings.STAFF_CHANNEL_ID = "-100staff"
    monkeypatch.setattr("outbox.worker.require_channel_membership", member_ok)
    manager = make_manager("restore-manager-990720")
    customer = make_customer(990720)
    order = make_order(customer, "restore-reapply-990720", version=2)
    deleted_doc = make_document(settings, order, "restore-deleted-990720")
    retained_doc = make_document(
        settings, order, "restore-retained-990720", REVISED_BYTES
    )
    mirror = make_mirror(deleted_doc, message_id=801)
    mirror.work.status = "pending"
    mirror.work.completed_at = None
    mirror.work.save(update_fields=["status", "completed_at"])
    release = make_release_work(
        order,
        deleted_doc,
        effect_key="release:restore-reapply-990720:v2",
    )
    DeliverySend.objects.create(
        order=order,
        file_reference=retained_doc,
        version=order.version,
        recipient_telegram_id=customer.telegram_id,
        message_id=301,
        sent_at=NOW,
    )

    delete_retained_document(
        deleted_doc.pk,
        actor=manager,
        correlation_key="delete-before-restore-990720",
        telegram=DeletionTelegram(),
        now=NOW,
    )
    records = export_deletion_records()
    assert len(records) == 1
    assert records[0]["file_reference"] == deleted_doc.reference
    assert records[0]["channel_copies"] == [
        {"channel_id": "-100staff", "message_id": 801}
    ]

    storage_path = settings.PRIVATE_DOCUMENT_ROOT / deleted_doc.reference
    storage_path.write_bytes(ARCHIVE_BYTES)
    FileReference.objects.filter(pk=deleted_doc.pk).update(available=True)
    DocumentDeletion.objects.all().delete()
    OutboxWork.objects.filter(pk__in=[mirror.work_id, release.pk]).update(
        status="pending",
        completed_at=None,
        outcome=None,
        failure_reason="",
        lease_expires_at=None,
        claim_token=None,
        next_retry_at=NOW,
    )
    assert deletion_recovery_issues(records)

    reapplied = reapply_deletion_records(records, now=NOW)
    assert len(reapplied) == 1
    assert deletion_recovery_issues(records) == []
    assert deletion_recovery_issues() == []
    assert not storage_path.exists()
    deleted_doc.refresh_from_db()
    retained_doc.refresh_from_db()
    assert deleted_doc.available is False
    assert retained_doc.available is True
    for work_id in (mirror.work_id, release.pk):
        work = OutboxWork.objects.get(pk=work_id)
        assert work.status == "skipped"
        assert work.outcome == {
            "state": "skipped",
            "reason": "document_deleted",
        }
    tasks = sorted(
        DeletionCleanupTask.objects.filter(
            deletion__file_reference=deleted_doc
        ).values_list("target_type", "status", "message_id")
    )
    assert tasks == [
        ("channel_copy", "pending", 801),
        ("private_bytes", "completed", None),
    ]
    assert len(reapply_deletion_records(records, now=NOW)) == 1
    assert DocumentDeletion.objects.count() == 1
    assert DeletionCleanupTask.objects.filter(
        deletion__file_reference=deleted_doc
    ).count() == 2
    assert deletion_recovery_issues(records) == []

    stale_telegram = DeletionTelegram()
    for work_id in (mirror.work_id, release.pk):
        result = process_outbox_work(
            work_id, telegram=stale_telegram, now=NOW
        )
        assert result.status == "skipped"
    assert stale_telegram.uploads == []
    with pytest.raises(OrderFileUnavailable):
        retrieve_order_archive(
            customer,
            order.reference,
            deleted_doc.reference,
            telegram=stale_telegram,
            now=NOW,
        )
    assert stale_telegram.uploads == []

    retained_telegram = DeletionTelegram()
    result = retrieve_order_archive(
        customer,
        order.reference,
        retained_doc.reference,
        telegram=retained_telegram,
        now=NOW,
    )
    assert result["status"] == "delivered"
    assert retained_telegram.uploads == [
        (
            customer.telegram_id,
            f"{order.reference}.zip",
            REVISED_BYTES,
            None,
        )
    ]
