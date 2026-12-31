import datetime
import hashlib
import struct
import zlib
from pathlib import Path

import pytest
from django.contrib.auth import get_user_model
from django.core.files.uploadedfile import SimpleUploadedFile
from django.db import IntegrityError, transaction
from django.test import Client
from django.urls import reverse

from access.models import Customer
from audit.models import ManagerAction
from orders.documents import (
    DeliveryArchiveError,
    register_delivery_archive,
)
from orders.models import DocumentMirror, FileReference, Order, SyntheticDataConsent
from outbox.models import OutboxWork
from outbox.worker import process_outbox_work
from revisions.models import Revision

PDF_MAIN = b"%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\nMAIN\n%%EOF\n"
PDF_SLIDES = b"%PDF-1.4\n2 0 obj\n<< /Type /Catalog >>\nendobj\nSLIDES\n%%EOF\n"
SLIDES_HTML = b"<!DOCTYPE html><html><body>slides</body></html>"
NOW = datetime.datetime(2027, 1, 6, 9, tzinfo=datetime.UTC)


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
        if entry.get("corrupt_crc"):
            crc ^= 0xFFFFFFFF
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
        unix = "external_attr" in entry
        central = struct.pack(
            "<IHHHHHHIIIHHHHHII",
            0x02014B50,
            0x0314 if unix else 20,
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


def paper_archive():
    return build_zip(
        [
            {"name": "main.pdf", "content": PDF_MAIN},
            {"name": "main.docx", "content": make_docx()},
        ]
    )


def slides_archive(main=PDF_MAIN, slides=PDF_SLIDES):
    return build_zip(
        [
            {"name": "main.pdf", "content": main},
            {"name": "main.docx", "content": make_docx()},
            {"name": "slides.pdf", "content": slides},
            {"name": "slides.html", "content": SLIDES_HTML},
        ]
    )


@pytest.fixture
def manager(db):
    return get_user_model().objects.create_user(
        username="archive-manager",
        password="unused-password",
        is_staff=True,
        is_superuser=True,
    )


@pytest.fixture
def base_order(db):
    customer = Customer.objects.create(
        telegram_id=990307, display_name="مشتری ۹۹۰۳۰۷"
    )
    order = Order.objects.create(
        customer=customer,
        reference="archive-seam-990307",
        title="Archive seam title",
        researcher_name="Researcher",
        state="accepted",
        offering="thesis",
        version=1,
        intake_completed=True,
    )
    return customer, order


@pytest.mark.django_db
def test_manager_upload_view_shows_consent_and_enforces_guards(
    settings, tmp_path, manager, base_order
):
    settings.PRIVATE_DOCUMENT_ROOT = tmp_path / "private-documents"
    customer, order = base_order
    wording = "متن رضایت داده‌های مصنوعی ۹۹۰۳۰۷"
    SyntheticDataConsent.objects.create(
        order=order,
        customer=customer,
        wording=wording,
        wording_version=3,
        accepted_at=NOW,
    )
    archive = slides_archive()
    path = reverse("admin:orders_order_upload_archive", args=[order.pk])
    client = Client()

    assert client.get(path).status_code == 302
    staff = get_user_model().objects.create_user(
        username="archive-staff",
        password="x",
        is_staff=True,
        is_superuser=False,
    )
    staff_client = Client()
    staff_client.force_login(staff)
    assert staff_client.get(path).status_code == 403
    assert (
        staff_client.post(
            path,
            {
                "expected_version": "1",
                "correlation_key": "staff-denied",
                "archive": SimpleUploadedFile("delivery.zip", archive),
            },
        ).status_code
        == 403
    )

    client.force_login(manager)
    page = client.get(path)
    assert page.status_code == 200
    html = page.content.decode()
    assert wording in html
    assert "Version 3" in html
    assert NOW.isoformat() in html
    assert 'name="expected_version" value="1"' in html
    assert 'name="archive"' in html

    unaccepted = Order.objects.create(
        customer=customer,
        reference="archive-seam-unaccepted",
        title="Unaccepted",
        state="awaiting_review",
        offering="paper",
        version=4,
        intake_completed=True,
    )
    unaccepted_path = reverse(
        "admin:orders_order_upload_archive", args=[unaccepted.pk]
    )
    rejected = client.post(
        unaccepted_path,
        {
            "expected_version": "4",
            "correlation_key": "unaccepted-key",
            "archive": SimpleUploadedFile("delivery.zip", archive),
        },
    )
    assert rejected.status_code == 409

    revision = Revision.objects.create(
        order=order,
        reference="revision-unconfirmed",
        status="awaiting_confirmation",
    )
    denied_revision = client.post(
        path,
        {
            "expected_version": "1",
            "correlation_key": "revision-key",
            "revision_id": str(revision.pk),
            "archive": SimpleUploadedFile("delivery.zip", archive),
        },
    )
    assert denied_revision.status_code == 409

    stale_order = Order.objects.create(
        customer=customer,
        reference="archive-seam-stale",
        title="Stale",
        state="accepted",
        offering="paper",
        version=5,
        intake_completed=True,
    )
    stale_path = reverse(
        "admin:orders_order_upload_archive", args=[stale_order.pk]
    )
    stale = client.post(
        stale_path,
        {
            "expected_version": "4",
            "correlation_key": "stale-key",
            "archive": SimpleUploadedFile("delivery.zip", archive),
        },
    )
    assert stale.status_code == 409
    assert b"Latest version is 5" in stale.content

    accepted = client.post(
        path,
        {
            "expected_version": "1",
            "correlation_key": "accepted-key",
            "archive": SimpleUploadedFile("delivery.zip", archive),
        },
    )
    assert accepted.status_code == 302
    stored = FileReference.objects.get(order=order, purpose="archive")
    assert stored.version == 2
    assert stored.available is True
    assert stored.revision is None
    assert stored.checksum == hashlib.sha256(archive).hexdigest()
    assert stored.size == len(archive)
    assert Path(stored.storage_path).read_bytes() == archive
    order.refresh_from_db()
    assert order.version == 2
    assert order.state == "accepted"
    assert OutboxWork.objects.filter(
        work_type="document_mirror",
        payload__document_reference=stored.reference,
    ).count() == 1
    assert DocumentMirror.objects.filter(file_reference=stored).count() == 1
    assert ManagerAction.objects.filter(correlation_key="accepted-key").count() == 1
    for key in ("unaccepted-key", "stale-key", "revision-key", "staff-denied"):
        assert not ManagerAction.objects.filter(correlation_key=key).exists()
    assert not FileReference.objects.filter(order__in=[unaccepted, stale_order]).exists()


@pytest.mark.django_db
def test_archive_size_format_and_safety_at_django_seam(
    settings, tmp_path, monkeypatch, manager, base_order
):
    settings.PRIVATE_DOCUMENT_ROOT = tmp_path / "private-documents"
    quarantine_root = tmp_path / "quarantine"
    _customer, order = base_order
    order.offering = "paper"
    order.save(update_fields=["offering"])

    with pytest.raises(DeliveryArchiveError, match="archive_too_large"):
        register_delivery_archive(
            order.pk,
            content=b"x" * 50_000_001,
            filename="delivery.zip",
            expected_version=1,
            actor=manager,
            correlation_key="too-large-key",
        )
    assert not FileReference.objects.exists()

    incomplete_cases = [
        build_zip([{"name": "main.docx", "content": make_docx()}]),
        build_zip([{"name": "main.pdf", "content": PDF_MAIN}]),
    ]
    for index, content in enumerate(incomplete_cases):
        with pytest.raises(DeliveryArchiveError, match="incomplete_archive"):
            register_delivery_archive(
                order.pk,
                content=content,
                filename="delivery.zip",
                expected_version=1,
                actor=manager,
                correlation_key=f"incomplete-key-{index}",
            )
    order.offering = "thesis_proposal"
    order.save(update_fields=["offering"])
    for index, content in enumerate(
        [
            build_zip(
                [
                    {"name": "main.pdf", "content": PDF_MAIN},
                    {"name": "main.docx", "content": make_docx()},
                ]
            ),
            slides_archive(slides=PDF_MAIN),
        ]
    ):
        with pytest.raises(DeliveryArchiveError):
            register_delivery_archive(
                order.pk,
                content=content,
                filename="delivery.zip",
                expected_version=1,
                actor=manager,
                correlation_key=f"slides-incomplete-{index}",
            )

    order.offering = "paper"
    order.save(update_fields=["offering"])
    monkeypatch.setattr("orders.documents.MAX_ARCHIVE_EXPANSION", 1024)
    unsafe_cases = [
        build_zip(
            [
                {"name": "main.pdf", "content": PDF_MAIN},
                {"name": "main.docx", "content": make_docx()},
                {"name": "../escape.pdf", "content": PDF_MAIN},
            ]
        ),
        build_zip(
            [
                {"name": "main.pdf", "content": PDF_MAIN},
                {"name": "main.docx", "content": make_docx()},
                {
                    "name": "link.pdf",
                    "content": b"main.pdf",
                    "external_attr": (0o120777 << 16),
                },
            ]
        ),
        build_zip(
            [
                {"name": "main.pdf", "content": PDF_MAIN},
                {"name": "main.pdf", "content": PDF_MAIN},
                {"name": "main.docx", "content": make_docx()},
            ]
        ),
        build_zip(
            [
                {"name": "main.pdf", "content": PDF_MAIN, "flags": 1},
                {"name": "main.docx", "content": make_docx()},
            ]
        ),
        build_zip(
            [
                {"name": "main.pdf", "content": PDF_MAIN, "corrupt_crc": True},
                {"name": "main.docx", "content": make_docx()},
            ]
        ),
        PDF_MAIN,
        build_zip(
            [
                {"name": "main.pdf", "content": b"MZ\x90\x00executable"},
                {"name": "main.docx", "content": make_docx()},
            ]
        ),
        build_zip(
            [
                {"name": "main.pdf", "content": PDF_MAIN},
                {"name": "main.docx", "content": make_docx()},
                {"name": "big.txt", "content": b"a" * 1025},
            ]
        ),
    ]
    for index, content in enumerate(unsafe_cases):
        with pytest.raises(DeliveryArchiveError, match="invalid_archive"):
            register_delivery_archive(
                order.pk,
                content=content,
                filename="delivery.zip",
                expected_version=1,
                actor=manager,
                correlation_key=f"unsafe-key-{index}",
            )
    quarantined = list(quarantine_root.glob("*"))
    assert len(quarantined) >= len(unsafe_cases)
    quarantined_bytes = {path.read_bytes() for path in quarantined}
    for content in unsafe_cases:
        assert content in quarantined_bytes
    assert not FileReference.objects.exists()
    assert not OutboxWork.objects.exists()
    assert not ManagerAction.objects.exists()


@pytest.mark.django_db
def test_archive_storage_mirror_audit_and_revision_seam(
    settings, tmp_path, manager, base_order
):
    settings.PRIVATE_DOCUMENT_ROOT = tmp_path / "private-documents"
    settings.STAFF_CHANNEL_ID = "-100staff"
    _customer, order = base_order
    archive = slides_archive()

    file_reference = register_delivery_archive(
        order.pk,
        content=archive,
        filename="delivery.zip",
        expected_version=1,
        actor=manager,
        correlation_key="seam-store-key",
    )
    assert file_reference.purpose == "archive"
    assert file_reference.version == 2
    assert file_reference.revision is None
    assert file_reference.available is True
    assert file_reference.size == len(archive)
    assert file_reference.checksum == hashlib.sha256(archive).hexdigest()
    storage_path = Path(file_reference.storage_path)
    assert storage_path.is_relative_to(tmp_path / "private-documents")
    assert storage_path.read_bytes() == archive
    order.refresh_from_db()
    assert order.version == 2

    work = OutboxWork.objects.get(
        work_type="document_mirror",
        payload__document_reference=file_reference.reference,
    )
    assert work.status == "pending"
    assert work.target_version == 2
    assert work.payload == {
        "order_reference": order.reference,
        "document_reference": file_reference.reference,
        "version": 2,
        "purpose": "archive",
    }
    mirror = DocumentMirror.objects.get(work=work)
    assert mirror.channel_id == ""
    assert mirror.message_id is None

    audit = ManagerAction.objects.get(correlation_key="seam-store-key")
    assert audit.manager_id == manager.pk
    assert audit.target_type == "order"
    assert audit.target_id == str(order.pk)
    assert audit.operation == "register_delivery_archive"
    assert audit.before["version"] == 1
    assert audit.after["version"] == 2
    assert audit.after["revision_id"] is None
    assert audit.after["checksum"] == file_reference.checksum
    assert audit.after["size"] == len(archive)
    serialized = str(audit.before) + str(audit.after)
    assert str(storage_path) not in serialized
    assert "Archive seam title" not in serialized

    class Telegram:
        def __init__(self):
            self.uploads = []

        def send_document_bytes(self, chat_id, filename, content, *, caption=None):
            self.uploads.append((chat_id, filename, content, caption))
            return {"ok": True, "result": {"message_id": 55}}

    telegram = Telegram()
    completed = process_outbox_work(work.pk, telegram=telegram, now=NOW)
    assert completed.status == "completed"
    assert len(telegram.uploads) == 1
    assert telegram.uploads[0][2] == archive
    assert telegram.uploads[0][0] == "-100staff"
    assert order.reference not in (telegram.uploads[0][3] or "")
    mirror.refresh_from_db()
    assert mirror.channel_id == "-100staff"
    assert mirror.message_id == 55

    revision = Revision.objects.create(
        order=order, reference="revision-confirmed", status="confirmed"
    )
    revised = slides_archive(
        main=b"%PDF-1.4\nREVISED MAIN\n%%EOF\n",
        slides=b"%PDF-1.4\nREVISED SLIDES\n%%EOF\n",
    )
    revised_file = register_delivery_archive(
        order.pk,
        content=revised,
        filename="revision.zip",
        expected_version=2,
        actor=manager,
        correlation_key="seam-revision-key",
        revision=revision,
    )
    assert revised_file.version == 3
    assert revised_file.revision_id == revision.pk
    assert revised_file.reference != file_reference.reference
    assert revised_file.storage_path != file_reference.storage_path
    assert Path(revised_file.storage_path).read_bytes() == revised
    original = FileReference.objects.get(pk=file_reference.pk)
    assert original.version == 2
    assert original.revision is None
    assert original.storage_path == file_reference.storage_path
    assert Path(original.storage_path).read_bytes() == archive
    order.refresh_from_db()
    assert order.version == 3
    assert OutboxWork.objects.filter(
        work_type="document_mirror",
        payload__order_reference=order.reference,
    ).count() == 2
    assert DocumentMirror.objects.filter(
        file_reference__order=order
    ).count() == 2


@pytest.mark.django_db
def test_archive_retry_idempotency_and_uniqueness(manager, base_order, settings, tmp_path):
    settings.PRIVATE_DOCUMENT_ROOT = tmp_path / "private-documents"
    _customer, order = base_order
    order.offering = "paper"
    order.save(update_fields=["offering"])
    first = paper_archive()
    second = build_zip(
        [
            {"name": "main.pdf", "content": b"%PDF-1.4\nSECOND\n%%EOF\n"},
            {"name": "main.docx", "content": make_docx()},
        ]
    )

    original = register_delivery_archive(
        order.pk,
        content=first,
        filename="delivery.zip",
        expected_version=1,
        actor=manager,
        correlation_key="retry-idempotent-key",
    )
    replay = register_delivery_archive(
        order.pk,
        content=first,
        filename="delivery.zip",
        expected_version=1,
        actor=manager,
        correlation_key="retry-idempotent-key",
    )
    assert replay.pk == original.pk
    assert FileReference.objects.count() == 1
    assert OutboxWork.objects.count() == 1
    assert DocumentMirror.objects.count() == 1
    assert ManagerAction.objects.count() == 1

    with pytest.raises(DeliveryArchiveError, match="archive_retry_conflict"):
        register_delivery_archive(
            order.pk,
            content=second,
            filename="delivery.zip",
            expected_version=1,
            actor=manager,
            correlation_key="retry-idempotent-key",
        )
    with pytest.raises(DeliveryArchiveError, match="archive_stale_version"):
        register_delivery_archive(
            order.pk,
            content=second,
            filename="delivery.zip",
            expected_version=1,
            actor=manager,
            correlation_key="replacement-key",
        )
    with pytest.raises(DeliveryArchiveError, match="archive_exists"):
        register_delivery_archive(
            order.pk,
            content=second,
            filename="delivery.zip",
            expected_version=2,
            actor=manager,
            correlation_key="replacement-v2-key",
        )
    order.refresh_from_db()
    assert order.version == 2
    assert FileReference.objects.count() == 1
    assert FileReference.objects.get().checksum == original.checksum
    assert OutboxWork.objects.count() == 1
    assert ManagerAction.objects.count() == 1

    with pytest.raises(IntegrityError):
        with transaction.atomic():
            FileReference.objects.create(
                order=order,
                reference="duplicate-db-archive",
                purpose="archive",
                available=True,
                storage_path="/tmp/other",
                checksum="0" * 64,
                size=1,
                version=2,
            )
    assert FileReference.objects.count() == 1
