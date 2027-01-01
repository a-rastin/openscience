import hashlib
from pathlib import Path

import pytest

from orders.documents import DocumentError, register_telegram_document
from orders.models import FileReference, Order
from access.models import Customer
from revisions.models import Revision
from outbox.telegram import TelegramAdapter

PDF = b"%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n"


@pytest.mark.django_db
def test_document_registration_binds_version_and_revision_to_the_owning_order(
    settings, tmp_path, monkeypatch
):
    settings.PRIVATE_DOCUMENT_ROOT = tmp_path / "private-documents"
    monkeypatch.setattr(
        TelegramAdapter,
        "download_file",
        lambda self, file_id, limit: (PDF, len(PDF)),
    )
    customer = Customer.objects.create(telegram_id=990105, display_name="مشتری")
    order = Order.objects.create(
        customer=customer,
        reference="document-version-order",
        title="",
        offering="paper",
    )
    other_order = Order.objects.create(
        customer=customer,
        reference="document-version-other-order",
        title="",
        offering="paper",
    )
    revision = Revision.objects.create(order=order, reference="revision-version")
    other_revision = Revision.objects.create(
        order=other_order, reference="revision-version-other"
    )

    reference = register_telegram_document(
        order,
        "proposal",
        {"file_id": "telegram-doc", "file_size": len(PDF)},
        retry_key="revision-document-key",
        version=2,
        revision=revision,
    )

    document = FileReference.objects.get(reference=reference)
    assert document.order_id == order.pk
    assert document.revision_id == revision.pk
    assert document.version == 2
    assert document.purpose == "proposal"
    assert document.available is True
    assert document.size == len(PDF)
    assert document.checksum == hashlib.sha256(PDF).hexdigest()
    assert Path(document.storage_path).read_bytes() == PDF
    assert Path(document.storage_path).is_relative_to(
        (tmp_path / "private-documents").resolve()
    )

    with pytest.raises(DocumentError, match="invalid_document"):
        register_telegram_document(
            order,
            "comments",
            {"file_id": "telegram-doc", "file_size": len(PDF)},
            retry_key="wrong-revision-key",
            version=2,
            revision=other_revision,
        )
    with pytest.raises(DocumentError, match="invalid_document"):
        register_telegram_document(
            order,
            "comments",
            {"file_id": "telegram-doc", "file_size": len(PDF)},
            retry_key="invalid-version-key",
            version=0,
        )
    assert not FileReference.objects.filter(
        order=order, purpose="comments"
    ).exists()
