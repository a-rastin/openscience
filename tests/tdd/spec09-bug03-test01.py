import datetime
import hashlib

import pytest
from django.contrib.auth import get_user_model
from django.test import Client
from django.urls import reverse

from access.models import Customer
from orders.models import (
    DeletionCleanupTask,
    DocumentMirror,
    FileReference,
    Order,
)
from orders.recovery import (
    deletion_recovery_issues,
    export_deletion_records,
    reapply_deletion_records,
)
from orders.retention import (
    channel_copy_status,
    cleanup_status,
    delete_retained_document,
    retry_deletion_cleanup,
)
from outbox.models import OutboxWork

NOW = datetime.datetime(2027, 3, 3, 9, 0, tzinfo=datetime.UTC)
ARCHIVE_BYTES = b"PK\x03\x04spec-09-bug-03-archive-bytes"


class DeletionTelegram:
    def __init__(self):
        self.deleted = []

    def delete_message(self, chat_id, message_id):
        if message_id is None:
            raise AssertionError("delete_message requires a message ID")
        self.deleted.append((chat_id, message_id))
        return {"ok": True, "result": True}


def make_manager(username):
    return get_user_model().objects.create_user(
        username=username,
        password="unused",
        is_staff=True,
        is_superuser=True,
    )


def make_document(settings, order, reference):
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


def make_uncertain_mirror(document, *, reason="telegram_outcome_uncertain"):
    work = OutboxWork.objects.create(
        work_type="document_mirror",
        status="uncertain",
        effect_key=f"document_mirror:{document.reference}",
        target_version=document.version,
        payload={
            "order_reference": document.order.reference,
            "document_reference": document.reference,
            "version": document.version,
            "purpose": document.purpose,
        },
        outcome={"state": "uncertain"},
        failure_reason=reason,
    )
    return DocumentMirror.objects.create(
        file_reference=document,
        work=work,
        channel_id="",
        message_id=None,
    )


@pytest.mark.django_db
def test_deleting_document_with_uncertain_mirror_keeps_unresolved_copy_and_blocks_complete_cleanup(
    settings, tmp_path
):
    settings.PRIVATE_DOCUMENT_ROOT = tmp_path / "private-documents"
    settings.STAFF_CHANNEL_ID = "-100staff"
    manager = make_manager("bug03-manager-990931")
    customer = Customer.objects.create(
        telegram_id=990931, display_name="Customer 990931"
    )
    order = Order.objects.create(
        customer=customer,
        reference="bug03-order-990931",
        title="Uncertain mirror order",
        researcher_name="Researcher",
        offering="paper",
        state="delivered",
        intake_completed=True,
        version=2,
    )
    document = make_document(settings, order, "bug03-document-990931")
    mirror = make_uncertain_mirror(document)
    assert channel_copy_status(document) == "unresolved copy"

    telegram = DeletionTelegram()
    deletion = delete_retained_document(
        document.pk,
        actor=manager,
        correlation_key="bug03-delete-990931",
        telegram=telegram,
        now=NOW,
    )

    mirror.work.refresh_from_db()
    assert mirror.work.status == "uncertain"
    assert mirror.work.outcome == {"state": "uncertain"}
    assert mirror.work.failure_reason == "telegram_outcome_uncertain"

    task = DeletionCleanupTask.objects.get(
        deletion=deletion, target_type="channel_copy"
    )
    assert task.status == "unresolved"
    assert task.message_id is None
    assert task.channel_id == "-100staff"
    assert task.failure_reason == "telegram_outcome_uncertain"
    assert task.evidence["outcome"] == {"state": "uncertain"}
    assert task.evidence["work_id"] == mirror.work_id

    assert channel_copy_status(document) == "unresolved removal"
    assert cleanup_status(document) != "complete"
    assert cleanup_status(document).startswith("unresolved:")
    assert telegram.deleted == []

    retry_deletion_cleanup(
        deletion.pk,
        actor=manager,
        correlation_key="bug03-retry-990931",
        telegram=telegram,
        now=NOW,
    )
    task.refresh_from_db()
    assert task.status == "unresolved"
    assert cleanup_status(document) != "complete"
    assert telegram.deleted == []

    client = Client()
    client.force_login(manager)
    page = client.get(reverse("admin:orders_retentionreview_changelist"))
    assert page.status_code == 200
    html = page.content.decode()
    assert "unresolved removal" in html
    assert "telegram_outcome_uncertain" in html

    records = export_deletion_records()
    assert len(records) == 1
    assert any(
        copy["message_id"] is None
        and copy.get("status") == "unresolved"
        and copy.get("failure_reason") == "telegram_outcome_uncertain"
        for copy in records[0]["channel_copies"]
    )
    task.delete()
    assert reapply_deletion_records(records, now=NOW)
    restored = DeletionCleanupTask.objects.get(
        deletion=deletion, target_type="channel_copy"
    )
    assert restored.status == "unresolved"
    assert restored.message_id is None
    assert restored.failure_reason == "telegram_outcome_uncertain"
    assert deletion_recovery_issues(records) == []
