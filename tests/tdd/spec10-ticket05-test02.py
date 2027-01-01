import datetime
import hashlib
import io
import json
import os
import zipfile

import pytest

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "openscience.test_settings")

import django

django.setup()

from django.contrib.auth import get_user_model  # noqa: E402
from django.test import Client  # noqa: E402
from django.urls import reverse  # noqa: E402

from access.models import Customer  # noqa: E402
from audit.models import ManagerAction  # noqa: E402
from orders.documents import (  # noqa: E402
    register_delivery_archive,
    retry_document_mirror,
)
from orders.models import (  # noqa: E402
    DeliverySend,
    DocumentMirror,
    FileReference,
    Order,
)
from outbox.models import OutboxWork  # noqa: E402
from outbox.telegram import TelegramError  # noqa: E402
from outbox.worker import process_outbox_work  # noqa: E402
from payments.models import PaymentObligation  # noqa: E402
from quotes.models import Quote  # noqa: E402
from revisions.models import Revision  # noqa: E402

FIRST_SEND_AT = datetime.datetime(2026, 9, 20, 8, 30, tzinfo=datetime.UTC)
SUBMIT_AT = datetime.datetime(2026, 10, 1, 12, 0, tzinfo=datetime.UTC)
CONFIRM_AT = datetime.datetime(2027, 1, 1, 10, 0, tzinfo=datetime.UTC)
NOW = datetime.datetime(2027, 1, 2, 9, 0, tzinfo=datetime.UTC)
SEND_AT = datetime.datetime(2027, 1, 2, 10, 0, tzinfo=datetime.UTC)


class RecordingTelegram:
    def __init__(self, *, fail=False):
        self.fail = fail
        self.uploads = []

    def send_document_bytes(self, chat_id, filename, content, *, caption=None):
        if self.fail:
            raise TelegramError("rejected", status_code=400, reason="telegram_rejected")
        self.uploads.append((chat_id, filename, content, caption))
        return {
            "ok": True,
            "result": {
                "message_id": 900 + len(self.uploads),
                "date": int(SEND_AT.timestamp()),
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


@pytest.mark.django_db
def test_marking_revised_files_ready_queues_release_once_keeps_revision_open_and_retries_mirror(
    settings, tmp_path, monkeypatch
):
    settings.PRIVATE_DOCUMENT_ROOT = tmp_path / "private-documents"
    settings.STAFF_CHANNEL_ID = "-100staff"
    monkeypatch.setattr(
        "outbox.worker.require_channel_membership", lambda _telegram_id: None
    )
    manager = get_user_model().objects.create_user(
        username="revision-ready-manager-105002",
        password="unused-password",
        is_staff=True,
        is_superuser=True,
    )
    customer = make_customer(105002)
    order = Order.objects.create(
        customer=customer,
        reference="revision-ready-105002",
        title="پایان‌نامه",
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
        reference="original-ready-105002",
        purpose="archive",
        available=True,
        version=2,
    )
    DeliverySend.objects.create(
        order=order,
        file_reference=original,
        version=2,
        recipient_telegram_id=customer.telegram_id,
        message_id=802,
        sent_at=FIRST_SEND_AT,
    )
    revision = Revision.objects.create(
        order=order,
        reference="rev-ready-105002",
        fee=350,
        status="confirmed",
        eligibility="paid",
        version=1,
        submitted_at=SUBMIT_AT,
        confirmed_at=CONFIRM_AT,
        due_at=CONFIRM_AT + datetime.timedelta(hours=96),
    )
    revised_bytes = paper_archive(b"REVISED-READY")
    revised = register_delivery_archive(
        order.pk,
        content=revised_bytes,
        filename="revised.zip",
        expected_version=2,
        actor=manager,
        correlation_key="spec10-05-ready-archive",
        revision=revision,
    )
    order.refresh_from_db()
    assert order.version == 3
    mirror = DocumentMirror.objects.get(file_reference=revised)
    mirror_work = mirror.work
    failed_mirror = process_outbox_work(
        mirror_work.id,
        telegram=RecordingTelegram(fail=True),
        now=NOW,
    )
    assert failed_mirror.status == "pending"
    assert failed_mirror.attempt_count == 1
    assert failed_mirror.failure_reason == "telegram_rejected"
    assert mirror_work.completed_at is None

    client = Client()
    client.force_login(manager)
    ready_path = reverse(
        "admin:revisions_revision_mark_ready", args=[revision.pk]
    )
    page = client.get(ready_path)
    assert page.status_code == 200
    assert b'name="expected_version" value="3"' in page.content
    assert "Mark revised files ready" in page.content.decode()

    ready = client.post(
        ready_path,
        {
            "expected_version": "3",
            "correlation_key": "spec10-05-ready",
        },
    )
    assert ready.status_code == 302
    revision.refresh_from_db()
    order.refresh_from_db()
    assert revision.status == "confirmed"
    assert order.state == "delivered"
    assert order.version == 3
    releases = OutboxWork.objects.filter(
        work_type="file_release",
        effect_key=f"release:{order.reference}:v3",
    )
    assert releases.count() == 1
    release = releases.get()
    assert release.target_version == 3
    assert release.payload == {
        "order_reference": order.reference,
        "telegram_id": customer.telegram_id,
        "document_reference": revised.reference,
    }
    action = ManagerAction.objects.get(correlation_key="spec10-05-ready")
    assert action.operation == "mark_revision_ready"
    assert action.target_type == "revision"
    assert action.target_id == str(revision.pk)
    assert action.after["release_effect_key"] == release.effect_key
    assert action.after["archive_reference"] == revised.reference
    assert action.after["version"] == 3
    serialized = json.dumps(
        {"before": action.before, "after": action.after},
        ensure_ascii=False,
    )
    assert "اصلاحیه" not in serialized

    obligations = list(
        PaymentObligation.objects.filter(quote=quote)
        .order_by("kind")
        .values_list("kind", "amount", "status")
    )
    assert obligations == [
        ("deposit", 200, "paid"),
        ("final_payment", 200, "paid"),
    ]

    replay = client.post(
        ready_path,
        {
            "expected_version": "3",
            "correlation_key": "spec10-05-ready",
        },
    )
    assert replay.status_code == 302
    assert OutboxWork.objects.filter(
        effect_key=f"release:{order.reference}:v3"
    ).count() == 1
    assert ManagerAction.objects.filter(
        operation="mark_revision_ready", target_id=str(revision.pk)
    ).count() == 1

    second = client.post(
        ready_path,
        {
            "expected_version": "3",
            "correlation_key": "spec10-05-ready-second",
        },
    )
    assert second.status_code == 409
    assert OutboxWork.objects.filter(
        effect_key=f"release:{order.reference}:v3"
    ).count() == 1
    assert ManagerAction.objects.filter(
        operation="mark_revision_ready", target_id=str(revision.pk)
    ).count() == 1

    release_telegram = RecordingTelegram()
    completed = process_outbox_work(
        release.id, telegram=release_telegram, now=NOW
    )
    assert completed.status == "completed"
    assert len(release_telegram.uploads) == 1
    assert release_telegram.uploads[0][0] == customer.telegram_id
    assert release_telegram.uploads[0][2] == revised_bytes
    assert DeliverySend.objects.filter(
        order=order, file_reference=revised
    ).count() == 1
    mirror_work.refresh_from_db()
    assert mirror_work.status == "pending"
    assert mirror_work.attempt_count == 1

    retried = retry_document_mirror(
        mirror.pk,
        actor=manager,
        correlation_key="spec10-05-mirror-retry",
    )
    assert retried.pk == mirror.pk
    mirror_telegram = RecordingTelegram()
    mirror_done = process_outbox_work(
        mirror_work.id, telegram=mirror_telegram, now=NOW
    )
    assert mirror_done.status == "completed"
    assert len(mirror_telegram.uploads) == 1
    assert mirror_telegram.uploads[0][0] == "-100staff"
    mirror.refresh_from_db()
    assert mirror.message_id is not None
    for unchanged in (quote, original):
        unchanged.refresh_from_db()
    assert (quote.option, quote.total, quote.duration) == (
        "standard",
        400,
        4,
    )
    assert original.version == 2
    sends = list(DeliverySend.objects.filter(order=order).order_by("id"))
    assert [(send.file_reference_id, send.message_id) for send in sends] == [
        (original.pk, 802),
        (revised.pk, 901),
    ]
    assert PaymentObligation.objects.filter(quote=quote).count() == 2
