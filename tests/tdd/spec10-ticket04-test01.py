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
from orders.models import DeliverySend, FileReference, Order  # noqa: E402
from revisions.models import Revision, RevisionVersion  # noqa: E402

FIRST_SEND_AT = datetime.datetime(2026, 9, 22, 8, 30, tzinfo=datetime.UTC)
SUBMIT_AT = datetime.datetime(2026, 10, 1, 12, 0, tzinfo=datetime.UTC)
AMEND_AT = datetime.datetime(2026, 10, 2, 12, 0, tzinfo=datetime.UTC)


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


def make_delivered_order(customer, reference):
    order = Order.objects.create(
        customer=customer,
        reference=reference,
        title="پایان‌نامه",
        researcher_name="پژوهشگر",
        offering="paper",
        state="delivered",
        intake_completed=True,
        version=2,
    )
    archive = FileReference.objects.create(
        order=order,
        reference=f"archive-{reference}",
        purpose="archive",
        available=True,
        version=order.version,
    )
    DeliverySend.objects.create(
        order=order,
        file_reference=archive,
        version=order.version,
        recipient_telegram_id=customer.telegram_id,
        message_id=745,
        sent_at=FIRST_SEND_AT,
    )
    return order


@pytest.mark.django_db
def test_manager_inspects_revision_and_opening_document_is_audited_without_contents(
    settings, tmp_path
):
    private_root = tmp_path / "private-documents"
    private_root.mkdir()
    settings.PRIVATE_DOCUMENT_ROOT = private_root
    User = get_user_model()
    manager = User.objects.create_user(
        username="revision-review-manager-104001",
        password="unused-password",
        is_staff=True,
        is_superuser=True,
    )
    staff = User.objects.create_user(
        username="revision-review-staff-104001",
        password="unused-password",
        is_staff=True,
        is_superuser=False,
    )
    customer = Customer.objects.create(
        telegram_id=104001, display_name="مشتری ۱۰۴۰۰۱"
    )
    text_order = make_delivered_order(customer, "revision-review-text-104001")
    text_revision = Revision.objects.create(
        order=text_order,
        reference="rev-dashboard-text-104001",
        fee=0,
        status="awaiting_confirmation",
        eligibility="free",
        version=2,
        submitted_at=SUBMIT_AT,
        request_text="متن جاری بازبینی",
    )
    RevisionVersion.objects.create(
        revision=text_revision,
        version=1,
        request_text="نسخه نخست",
        submitted_at=SUBMIT_AT,
    )
    RevisionVersion.objects.create(
        revision=text_revision,
        version=2,
        request_text="متن جاری بازبینی",
        submitted_at=AMEND_AT,
    )

    doc_order = make_delivered_order(customer, "revision-review-doc-104001")
    document_bytes = make_docx()
    revision_doc = Revision.objects.create(
        order=doc_order,
        reference="rev-dashboard-doc-104001",
        fee=0,
        status="awaiting_confirmation",
        eligibility="free",
        version=2,
        submitted_at=SUBMIT_AT,
        document_reference="revision-word-104001",
    )
    RevisionVersion.objects.create(
        revision=revision_doc,
        version=1,
        request_text="نسخه پیش از فایل",
        submitted_at=SUBMIT_AT,
    )
    RevisionVersion.objects.create(
        revision=revision_doc,
        version=2,
        document_reference="revision-word-104001",
        submitted_at=AMEND_AT,
    )
    storage_path = private_root / "revision-word-104001.docx"
    storage_path.write_bytes(document_bytes)
    document = FileReference.objects.create(
        order=doc_order,
        reference="revision-word-104001",
        purpose="revision",
        available=True,
        storage_path=str(storage_path),
        checksum=hashlib.sha256(document_bytes).hexdigest(),
        size=len(document_bytes),
        version=2,
        revision=revision_doc,
    )

    text_confirm = reverse(
        "admin:revisions_revision_confirm", args=[text_revision.pk]
    )
    doc_confirm = reverse("admin:revisions_revision_confirm", args=[revision_doc.pk])
    doc_change = reverse("admin:revisions_revision_change", args=[revision_doc.pk])
    download = reverse(
        "admin:revisions_revision_download_document",
        args=[revision_doc.pk, document.pk],
    )

    anonymous = Client()
    assert anonymous.get(text_confirm).status_code == 302
    assert anonymous.get(download).status_code == 302

    staff_client = Client()
    staff_client.force_login(staff)
    assert staff_client.get(text_confirm).status_code == 403
    assert staff_client.get(doc_confirm).status_code == 403
    assert staff_client.get(doc_change).status_code == 403
    assert staff_client.get(download).status_code == 403

    client = Client()
    client.force_login(manager)
    text_page = client.get(text_confirm)
    assert text_page.status_code == 200
    text_html = text_page.content.decode()
    assert "متن جاری بازبینی" in text_html
    assert "نسخه نخست" in text_html
    assert "Version 1" in text_html
    assert "Version 2" in text_html
    assert "Free" in text_html
    assert 'name="expected_version" value="2"' in text_html
    assert f"/admin/revisions/revision/{text_revision.pk}/confirm/" in text_html

    doc_page = client.get(doc_confirm)
    assert doc_page.status_code == 200
    doc_html = doc_page.content.decode()
    assert "نسخه پیش از فایل" in doc_html
    assert "Version 1" in doc_html
    assert "Version 2" in doc_html
    assert "Free" in doc_html
    assert download in doc_html
    assert 'name="expected_version" value="2"' in doc_html

    change_page = client.get(doc_change)
    assert change_page.status_code == 200
    change_html = change_page.content.decode()
    assert "Version 1" in change_html
    assert "Version 2" in change_html
    assert "Free" in change_html
    assert download in change_html

    assert not ManagerAction.objects.exists()
    response = client.get(download)
    assert response.status_code == 200
    assert b"".join(response.streaming_content) == document_bytes
    assert response["Content-Disposition"].startswith("attachment;")

    action = ManagerAction.objects.get()
    assert action.manager_id == manager.pk
    assert action.target_type == "file_reference"
    assert action.target_id == str(document.pk)
    assert action.operation == "download_revision_document"
    assert action.after["order_reference"] == doc_order.reference
    assert action.after["revision_reference"] == revision_doc.reference
    assert action.after["version"] == 2
    serialized = json.dumps(
        {"before": action.before, "after": action.after}, ensure_ascii=False
    )
    assert "نسخه پیش از فایل" not in serialized
    assert "متن جاری بازبینی" not in serialized
    assert str(storage_path) not in serialized
    assert hashlib.sha256(document_bytes).hexdigest() not in serialized
    assert "private" not in serialized
