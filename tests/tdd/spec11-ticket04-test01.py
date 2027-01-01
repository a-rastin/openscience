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
from django.test import Client  # noqa: E402
from django.urls import reverse  # noqa: E402

from access.models import Customer  # noqa: E402
from audit.models import ManagerAction  # noqa: E402
from orders.models import (  # noqa: E402
    DocumentDeletion,
    FileReference,
    IntakeAnswer,
    IntakeDraft,
    Order,
)
from revisions.models import Revision, RevisionVersion  # noqa: E402

NOW = datetime.datetime(2027, 1, 1, 10, 0, tzinfo=datetime.UTC)


def make_docx():
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as archive:
        for name, content in (
            ("[Content_Types].xml", b"<Types/>"),
            ("word/document.xml", b"<w:document><w:body>private</w:body></w:document>"),
        ):
            info = zipfile.ZipInfo(name)
            info.external_attr = 0o100644 << 16
            archive.writestr(info, content)
    return buffer.getvalue()


@pytest.mark.django_db
def test_downloads_authorize_session_target_and_document_version_and_audit_exact_bytes(
    settings, tmp_path
):
    settings.PRIVATE_DOCUMENT_ROOT = tmp_path / "private-documents"
    root = settings.PRIVATE_DOCUMENT_ROOT
    root.mkdir(parents=True)
    User = get_user_model()
    manager = User.objects.create_user(
        username="manager-110401",
        password="unused-password",
        is_staff=True,
        is_superuser=True,
    )
    staff = User.objects.create_user(
        username="staff-110401",
        password="unused-password",
        is_staff=True,
        is_superuser=False,
    )
    customer = Customer.objects.create(
        telegram_id=110401, display_name="Download Customer 110401"
    )
    order = Order.objects.create(
        customer=customer,
        reference="download-order-110401",
        title="Download title 110401",
        researcher_name="Researcher",
        state="awaiting_review",
        offering="thesis",
        version=1,
        intake_completed=True,
    )
    source_bytes = b"%PDF-1.4\nSOURCE-BYTES-110401\n%%EOF\n"
    source_path = root / "source-110401"
    source_path.write_bytes(source_bytes)
    source = FileReference.objects.create(
        order=order,
        reference="source-110401",
        purpose="proposal",
        available=True,
        storage_path=str(source_path),
        checksum=hashlib.sha256(source_bytes).hexdigest(),
        size=len(source_bytes),
        version=1,
    )
    draft = IntakeDraft.objects.create(
        customer=customer,
        order=order,
        reference="download-draft-110401",
        offering="thesis",
        current_step="completed",
        status="completed",
    )
    IntakeAnswer.objects.create(
        draft=draft, field="proposal", value=source.reference
    )

    source_url = reverse(
        "admin:orders_order_download_document",
        args=[order.pk, source.pk],
    )
    anonymous = Client()
    anonymous_response = anonymous.get(source_url, secure=True)
    assert anonymous_response.status_code == 302
    assert not ManagerAction.objects.filter(
        operation="download_order_document"
    ).exists()

    staff_client = Client()
    staff_client.force_login(staff)
    assert staff_client.get(source_url, secure=True).status_code == 403

    client = Client()
    client.force_login(manager)
    response = client.get(source_url, secure=True)
    assert response.status_code == 200
    assert b"".join(response.streaming_content) == source_bytes
    action = ManagerAction.objects.get(operation="download_order_document")
    assert action.manager_id == manager.pk
    assert action.target_type == "file_reference"
    assert action.target_id == str(source.pk)
    serialized = str({"before": action.before, "after": action.after})
    assert str(source_path) not in serialized
    assert source.checksum not in serialized

    other_order = Order.objects.create(
        customer=customer,
        reference="download-other-110401",
        title="Other order 110401",
        researcher_name="Researcher",
        state="awaiting_review",
        offering="thesis",
        version=1,
        intake_completed=True,
    )
    mismatched_url = reverse(
        "admin:orders_order_download_document",
        args=[other_order.pk, source.pk],
    )
    assert client.get(mismatched_url, secure=True).status_code == 404
    assert ManagerAction.objects.filter(
        operation="download_order_document"
    ).count() == 1

    DocumentDeletion.objects.create(
        file_reference=source,
        deleted_at=NOW,
        deleted_by=manager,
        reason="Retention",
    )
    deleted_response = client.get(source_url, secure=True)
    assert deleted_response.status_code == 404
    assert b"SOURCE-BYTES-110401" not in deleted_response.content
    assert ManagerAction.objects.filter(
        operation="download_order_document"
    ).count() == 1

    quarantined_bytes = b"%PDF-1.4\nQUARANTINED-BYTES-110401\n%%EOF\n"
    quarantine_root = tmp_path / "quarantine"
    quarantine_root.mkdir()
    quarantine_path = quarantine_root / "quarantined-110401"
    quarantine_path.write_bytes(quarantined_bytes)
    quarantined = FileReference.objects.create(
        order=order,
        reference="quarantined-110401",
        purpose="findings_file",
        available=False,
        storage_path=str(quarantine_path),
        checksum=hashlib.sha256(quarantined_bytes).hexdigest(),
        size=len(quarantined_bytes),
        version=1,
    )
    IntakeAnswer.objects.filter(draft=draft, field="proposal").update(
        value=quarantined.reference
    )
    quarantined_url = reverse(
        "admin:orders_order_download_document",
        args=[order.pk, quarantined.pk],
    )
    quarantined_response = client.get(quarantined_url, secure=True)
    assert quarantined_response.status_code == 404
    assert b"QUARANTINED-BYTES-110401" not in quarantined_response.content

    revision_order = Order.objects.create(
        customer=customer,
        reference="download-revision-110401",
        title="Revision order 110401",
        researcher_name="Researcher",
        state="delivered",
        offering="paper",
        version=2,
        intake_completed=True,
    )
    revision = Revision.objects.create(
        order=revision_order,
        reference="download-rev-110401",
        fee=0,
        status="awaiting_confirmation",
        eligibility="free",
        version=2,
        submitted_at=NOW,
        document_reference="revision-doc-110401",
    )
    RevisionVersion.objects.create(
        revision=revision,
        version=1,
        request_text="Earlier revision text 110401",
        submitted_at=NOW,
    )
    RevisionVersion.objects.create(
        revision=revision,
        version=2,
        document_reference="revision-doc-110401",
        submitted_at=NOW,
    )
    document_bytes = make_docx()
    revision_path = root / "revision-doc-110401"
    revision_path.write_bytes(document_bytes)
    revision_document = FileReference.objects.create(
        order=revision_order,
        reference="revision-doc-110401",
        purpose="revision",
        available=True,
        storage_path=str(revision_path),
        checksum=hashlib.sha256(document_bytes).hexdigest(),
        size=len(document_bytes),
        version=3,
        revision=revision,
    )
    revision_url = reverse(
        "admin:revisions_revision_download_document",
        args=[revision.pk, revision_document.pk],
    )
    assert anonymous.get(revision_url, secure=True).status_code == 302
    assert staff_client.get(revision_url, secure=True).status_code == 403
    stale_version = client.get(revision_url, secure=True)
    assert stale_version.status_code == 404
    assert not ManagerAction.objects.filter(
        operation="download_revision_document"
    ).exists()

    revision_document.version = 2
    revision_document.save(update_fields=["version"])
    downloaded = client.get(revision_url, secure=True)
    assert downloaded.status_code == 200
    assert b"".join(downloaded.streaming_content) == document_bytes
    revision_action = ManagerAction.objects.get(
        operation="download_revision_document"
    )
    assert revision_action.manager_id == manager.pk
    assert revision_action.target_type == "file_reference"
    assert revision_action.target_id == str(revision_document.pk)
    assert revision_action.after == {
        "order_reference": revision_order.reference,
        "revision_reference": revision.reference,
        "version": 2,
    }
    serialized_revision = str(
        {"before": revision_action.before, "after": revision_action.after}
    )
    assert str(revision_path) not in serialized_revision
    assert revision_document.checksum not in serialized_revision
    assert "Earlier revision text 110401" not in serialized_revision
