import hashlib
import io
import zipfile

import pytest
from django.contrib.auth import get_user_model

from access.models import Customer
from orders.documents import DeliveryArchiveError, register_delivery_archive
from orders.models import FileReference, Order

PDF = b"%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\nMAIN\n%%EOF\n"


def make_zip(entries):
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as archive:
        for name, content, mode in entries:
            info = zipfile.ZipInfo(name)
            info.external_attr = mode << 16
            archive.writestr(info, content)
    return buffer.getvalue()


def make_docx():
    return make_zip(
        [
            ("[Content_Types].xml", b"<Types/>", 0o100644),
            ("word/document.xml", b"<w:document/>", 0o100644),
        ]
    )


def paper_archive(mode, extra=()):
    return make_zip(
        [
            ("main.pdf", PDF, mode),
            ("main.docx", make_docx(), mode),
            *extra,
        ]
    )


def make_order(telegram_id, reference):
    customer = Customer.objects.create(
        telegram_id=telegram_id, display_name=f"Customer {telegram_id}"
    )
    return Order.objects.create(
        customer=customer,
        reference=reference,
        title="Archive mode order",
        researcher_name="Researcher",
        state="accepted",
        offering="paper",
        version=1,
        intake_completed=True,
    )


@pytest.mark.django_db
def test_delivery_archive_accepts_permission_bits_without_file_type_and_still_rejects_links(
    settings, tmp_path
):
    settings.PRIVATE_DOCUMENT_ROOT = tmp_path / "private-documents"
    manager = get_user_model().objects.create_user(
        username="bug06-manager-990961",
        password="unused",
        is_staff=True,
        is_superuser=True,
    )

    for index, mode in enumerate((0o600, 0o100644)):
        order = make_order(990961 + index, f"bug06-order-99096{index + 1}")
        content = paper_archive(mode)
        stored = register_delivery_archive(
            order.pk,
            content=content,
            filename="delivery.zip",
            expected_version=1,
            actor=manager,
            correlation_key=f"bug06-accept-{index}",
        )
        order.refresh_from_db()
        assert order.version == 2
        assert stored.checksum == hashlib.sha256(content).hexdigest()
        assert stored.size == len(content)

    for index, special_mode in enumerate((0o120777, 0o010644)):
        order = make_order(990963 + index, f"bug06-reject-99096{index + 1}")
        content = paper_archive(
            0o100644, extra=[("special.pdf", PDF, special_mode)]
        )
        with pytest.raises(DeliveryArchiveError) as error:
            register_delivery_archive(
                order.pk,
                content=content,
                filename="delivery.zip",
                expected_version=1,
                actor=manager,
                correlation_key=f"bug06-reject-{index}",
            )
        assert error.value.reason == "invalid_archive"
        order.refresh_from_db()
        assert order.version == 1
        assert not FileReference.objects.filter(order=order).exists()
