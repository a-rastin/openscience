import datetime
import hashlib
import io
import os
import zipfile

import pytest

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "openscience.test_settings")

import django

django.setup()

from django.contrib.auth import get_user_model  # noqa: E402
from django.core.files.uploadedfile import SimpleUploadedFile  # noqa: E402
from django.test import Client  # noqa: E402
from django.urls import reverse  # noqa: E402

from access.models import Customer  # noqa: E402
from audit.models import ManagerAction  # noqa: E402
from orders.models import DeliverySend, DocumentMirror, FileReference, Order  # noqa: E402
from outbox.models import OutboxWork  # noqa: E402
from revisions.models import Revision  # noqa: E402

FIRST_SEND_AT = datetime.datetime(2026, 9, 20, 8, 30, tzinfo=datetime.UTC)
SUBMIT_AT = datetime.datetime(2026, 10, 1, 12, 0, tzinfo=datetime.UTC)
CONFIRM_AT = datetime.datetime(2027, 1, 1, 10, 0, tzinfo=datetime.UTC)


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


def incomplete_archive():
    return make_zip(
        [
            (
                "main.pdf",
                b"%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\nMAIN\n%%EOF\n",
            ),
        ]
    )


def make_customer(telegram_id):
    return Customer.objects.create(
        telegram_id=telegram_id, display_name=f"مشتری {telegram_id}"
    )


def make_delivered_order(customer, reference, *, version):
    order = Order.objects.create(
        customer=customer,
        reference=reference,
        title="پایان‌نامه",
        researcher_name="پژوهشگر",
        offering="paper",
        state="delivered",
        intake_completed=True,
        version=version,
    )
    return order


def make_archive(settings, order, reference, version, content, *, revision=None):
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
        version=version,
        revision=revision,
    )


@pytest.mark.django_db
def test_manager_registers_revised_zip_rejects_invalid_and_preserves_earlier_versions(
    settings, tmp_path
):
    settings.PRIVATE_DOCUMENT_ROOT = tmp_path / "private-documents"
    manager = get_user_model().objects.create_user(
        username="revision-archive-manager-105001",
        password="unused-password",
        is_staff=True,
        is_superuser=True,
    )
    customer = make_customer(105001)
    order = make_delivered_order(customer, "revision-archive-105001", version=3)
    original_bytes = paper_archive(b"ORIGINAL")
    original = make_archive(
        settings, order, "original-archive-105001", 2, original_bytes
    )
    DeliverySend.objects.create(
        order=order,
        file_reference=original,
        version=2,
        recipient_telegram_id=customer.telegram_id,
        message_id=801,
        sent_at=FIRST_SEND_AT,
    )
    earlier_revision = Revision.objects.create(
        order=order,
        reference="rev-earlier-105001",
        fee=0,
        status="delivered",
        eligibility="free",
        version=1,
        submitted_at=SUBMIT_AT,
        confirmed_at=CONFIRM_AT,
        due_at=CONFIRM_AT + datetime.timedelta(hours=96),
    )
    earlier_bytes = paper_archive(b"EARLIER")
    earlier_archive = make_archive(
        settings,
        order,
        "earlier-revision-archive-105001",
        3,
        earlier_bytes,
        revision=earlier_revision,
    )
    confirmed_revision = Revision.objects.create(
        order=order,
        reference="rev-current-105001",
        fee=350,
        status="confirmed",
        eligibility="paid",
        version=1,
        submitted_at=SUBMIT_AT,
        confirmed_at=CONFIRM_AT,
        due_at=CONFIRM_AT + datetime.timedelta(hours=96),
    )

    other_order = make_delivered_order(
        customer, "revision-archive-other-105001", version=2
    )
    other_revision = Revision.objects.create(
        order=other_order,
        reference="rev-other-105001",
        fee=0,
        status="confirmed",
        eligibility="free",
        version=1,
        submitted_at=SUBMIT_AT,
        confirmed_at=CONFIRM_AT,
        due_at=CONFIRM_AT + datetime.timedelta(hours=96),
    )

    unconfirmed_order = make_delivered_order(
        customer, "revision-archive-unconfirmed-105001", version=2
    )
    unconfirmed_revision = Revision.objects.create(
        order=unconfirmed_order,
        reference="rev-unconfirmed-105001",
        fee=0,
        status="awaiting_confirmation",
        eligibility="free",
        version=1,
        submitted_at=SUBMIT_AT,
    )

    client = Client()
    client.force_login(manager)
    upload_path = reverse(
        "admin:orders_order_upload_archive", args=[order.pk]
    )

    incompatible = client.post(
        upload_path,
        {
            "expected_version": "3",
            "correlation_key": "spec10-05-incomplete",
            "revision_id": str(confirmed_revision.pk),
            "archive": SimpleUploadedFile(
                "revised.zip", incomplete_archive()
            ),
        },
    )
    assert incompatible.status_code == 400
    assert b"missing required files" in incompatible.content

    mismatched = client.post(
        upload_path,
        {
            "expected_version": "3",
            "correlation_key": "spec10-05-mismatch",
            "revision_id": str(other_revision.pk),
            "archive": SimpleUploadedFile(
                "revised.zip", paper_archive(b"MISMATCH")
            ),
        },
    )
    assert mismatched.status_code == 409

    unconfirmed_path = reverse(
        "admin:orders_order_upload_archive", args=[unconfirmed_order.pk]
    )
    unconfirmed = client.post(
        unconfirmed_path,
        {
            "expected_version": "2",
            "correlation_key": "spec10-05-unconfirmed",
            "revision_id": str(unconfirmed_revision.pk),
            "archive": SimpleUploadedFile(
                "revised.zip", paper_archive(b"UNCONFIRMED")
            ),
        },
    )
    assert unconfirmed.status_code == 409

    order.refresh_from_db()
    assert order.version == 3
    assert not FileReference.objects.filter(
        revision=confirmed_revision
    ).exists()
    assert not FileReference.objects.filter(
        revision=other_revision
    ).exists()
    assert not FileReference.objects.filter(
        revision=unconfirmed_revision
    ).exists()
    for key in (
        "spec10-05-incomplete",
        "spec10-05-mismatch",
        "spec10-05-unconfirmed",
    ):
        assert not ManagerAction.objects.filter(correlation_key=key).exists()

    revised_bytes = paper_archive(b"REVISED")
    uploaded = client.post(
        upload_path,
        {
            "expected_version": "3",
            "correlation_key": "spec10-05-revised",
            "revision_id": str(confirmed_revision.pk),
            "archive": SimpleUploadedFile("revised.zip", revised_bytes),
        },
    )
    assert uploaded.status_code == 302
    order.refresh_from_db()
    assert order.version == 4
    revised = FileReference.objects.get(
        order=order, revision=confirmed_revision, purpose="archive"
    )
    assert revised.version == 4
    assert revised.available is True
    assert revised.checksum == hashlib.sha256(revised_bytes).hexdigest()
    assert revised.size == len(revised_bytes)
    assert (settings.PRIVATE_DOCUMENT_ROOT / revised.reference).read_bytes() == revised_bytes

    original.refresh_from_db()
    earlier_archive.refresh_from_db()
    assert original.version == 2
    assert original.reference == "original-archive-105001"
    assert (settings.PRIVATE_DOCUMENT_ROOT / original.reference).read_bytes() == original_bytes
    assert earlier_archive.version == 3
    assert earlier_archive.reference == "earlier-revision-archive-105001"
    assert (settings.PRIVATE_DOCUMENT_ROOT / earlier_archive.reference).read_bytes() == earlier_bytes
    assert DeliverySend.objects.filter(order=order).count() == 1
    assert DeliverySend.objects.get(order=order).file_reference_id == original.pk
    confirmed_revision.refresh_from_db()
    assert confirmed_revision.status == "confirmed"
    assert OutboxWork.objects.filter(
        work_type="document_mirror",
        payload__document_reference=revised.reference,
    ).count() == 1
    assert DocumentMirror.objects.filter(file_reference=revised).count() == 1
    action = ManagerAction.objects.get(correlation_key="spec10-05-revised")
    assert action.operation == "register_delivery_archive"
    assert action.after["revision_id"] == confirmed_revision.pk
    assert action.after["version"] == 4

    revision_page = client.get(
        reverse("admin:revisions_revision_change", args=[confirmed_revision.pk])
    )
    assert revision_page.status_code == 200
    html = revision_page.content.decode()
    assert "Mark revised files ready" in html
    assert reverse(
        "admin:revisions_revision_mark_ready",
        args=[confirmed_revision.pk],
    ) in html
