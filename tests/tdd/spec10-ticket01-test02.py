import datetime
import hashlib
import io
import os
import zipfile

import pytest

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "openscience.test_settings")

import django

django.setup()

from rest_framework.test import APIRequestFactory  # noqa: E402

from access.models import Customer  # noqa: E402
from access.views import UpdateView  # noqa: E402
from orders.models import DeliverySend, FileReference, Order  # noqa: E402
from outbox import clock  # noqa: E402
from outbox.telegram import TelegramAdapter  # noqa: E402
from revisions.models import Revision  # noqa: E402

FIRST_SEND_AT = datetime.datetime(2026, 9, 22, 8, 30, tzinfo=datetime.UTC)
EARLY_AT = datetime.datetime(2026, 10, 1, 12, 0, tzinfo=datetime.UTC)
LATER_AT = datetime.datetime(2026, 10, 1, 13, 0, tzinfo=datetime.UTC)
MAX_UPLOAD_SIZE = 20_000_000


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


def make_customer(telegram_id):
    return Customer.objects.create(
        telegram_id=telegram_id, display_name=f"مشتری {telegram_id}"
    )


def make_delivered_order(customer, reference, *, offering="paper"):
    order = Order.objects.create(
        customer=customer,
        reference=reference,
        title="پایان‌نامه",
        researcher_name="پژوهشگر",
        offering=offering,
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
        message_id=502,
        sent_at=FIRST_SEND_AT,
    )
    return order


def post_update(factory, sender_id, body, retry_key):
    view = UpdateView.as_view()
    request = factory.post(
        "/private/v1/updates/",
        data={
            "display_name": f"مشتری {sender_id}",
            "chat_type": "private",
            **body,
        },
        format="json",
        HTTP_AUTHORIZATION=f"Bearer {os.environ['BOT_API_TOKEN']}",
        HTTP_X_TELEGRAM_SENDER_ID=str(sender_id),
        HTTP_IDEMPOTENCY_KEY=retry_key,
    )
    return view(request)


@pytest.mark.django_db
def test_revision_word_upload_and_invalid_attempts(settings, tmp_path, monkeypatch):
    settings.PRIVATE_DOCUMENT_ROOT = tmp_path / "private-documents"
    monkeypatch.setattr(
        "access.views.require_channel_membership", lambda _telegram_id: None
    )
    word = make_docx()
    script = b"#!/bin/sh\necho unsafe\n"
    files = {"word": word, "script": script}
    errors = {"script": None}

    def download(self, file_id, limit):
        if file_id == "oversized":
            return b"%PDF-1.4\n%%EOF\n", MAX_UPLOAD_SIZE + 1
        return files[file_id], len(files[file_id])

    monkeypatch.setattr(TelegramAdapter, "download_file", download)
    monkeypatch.setattr(clock, "now", lambda: EARLY_AT)

    customer = make_customer(101012)
    order = make_delivered_order(customer, "revision-doc-order-101012")
    other = make_delivered_order(customer, "revision-doc-other-101012")
    foreign_file = FileReference.objects.create(
        order=other,
        reference="foreign-revision-reference-101012",
        purpose="revision",
        available=True,
    )
    factory = APIRequestFactory()

    prompt = post_update(
        factory,
        customer.telegram_id,
        {"kind": "callback", "text": f"revision:start:{order.reference}"},
        "spec10-02-prompt",
    )
    assert prompt.status_code == 200

    rejected = [
        (
            {"kind": "message", "text": "   "},
            "spec10-02-empty",
            400,
            "invalid_revision_content",
        ),
        (
            {"kind": "message", "text": ""},
            "spec10-02-empty-empty",
            400,
            "invalid_revision_content",
        ),
        (
            {
                "kind": "message",
                "text": "",
                "telegram_document": {
                    "file_id": "script",
                    "file_size": len(script),
                    "file_name": "revision.docx",
                },
            },
            "spec10-02-disguised",
            400,
            "invalid_document",
        ),
        (
            {
                "kind": "message",
                "text": "",
                "telegram_document": {
                    "file_id": "word",
                    "file_size": MAX_UPLOAD_SIZE + 1,
                    "file_name": "revision.docx",
                },
            },
            "spec10-02-oversized",
            400,
            "document_too_large",
        ),
        (
            {
                "kind": "message",
                "text": "",
                "file_reference": foreign_file.reference,
            },
            "spec10-02-foreign",
            400,
            "invalid_document",
        ),
    ]
    for body, retry_key, status, reason in rejected:
        response = post_update(
            factory, customer.telegram_id, body, retry_key
        )
        assert response.status_code == status, response.data
        assert response.data["reason"] == reason
        assert foreign_file.reference not in str(response.data)
    assert Revision.objects.filter(order=order).count() == 0
    assert FileReference.objects.filter(order=order, revision__isnull=False).count() == 0

    monkeypatch.setattr(clock, "now", lambda: LATER_AT)
    accepted = post_update(
        factory,
        customer.telegram_id,
        {
            "kind": "message",
            "text": "",
            "telegram_document": {
                "file_id": "word",
                "file_size": len(word),
                "file_name": "revision.docx",
            },
        },
        "spec10-02-valid",
    )
    assert accepted.status_code == 200, accepted.data
    body = accepted.data
    assert body["version"] == 1
    assert body["submitted_at"] == LATER_AT.isoformat()
    assert body["eligibility"] == "free"
    assert body["fee"] == 0
    assert body["next_action"] == "await_confirmation"

    revision = Revision.objects.get(order=order)
    assert revision.reference == body["reference"]
    assert revision.status == "awaiting_confirmation"
    assert revision.eligibility == "free"
    assert revision.fee == 0
    assert revision.submitted_at == LATER_AT
    assert revision.request_text == ""
    document = FileReference.objects.get(reference=revision.document_reference)
    assert document.order_id == order.pk
    assert document.revision_id == revision.pk
    assert document.purpose == "revision"
    assert document.available is True
    assert document.size == len(word)
    assert document.checksum == hashlib.sha256(word).hexdigest()
    assert document.version == 1
    from pathlib import Path

    assert Path(document.storage_path).read_bytes() == word
    assert Path(document.storage_path).is_relative_to(
        (tmp_path / "private-documents").resolve()
    )
    assert str(document.storage_path) not in str(body)
