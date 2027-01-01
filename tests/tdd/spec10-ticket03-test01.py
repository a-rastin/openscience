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
from revisions.models import Revision, RevisionVersion  # noqa: E402

FIRST_SEND_AT = datetime.datetime(2026, 9, 22, 8, 30, tzinfo=datetime.UTC)
SUBMIT_AT = datetime.datetime(2026, 10, 1, 12, 0, tzinfo=datetime.UTC)
DOCUMENT_AT = datetime.datetime(2026, 10, 23, 12, 0, tzinfo=datetime.UTC)
FINAL_AT = datetime.datetime(2026, 10, 24, 12, 0, tzinfo=datetime.UTC)


def make_docx():
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as archive:
        for name, content in (
            ("[Content_Types].xml", b"<Types/>"),
            ("word/document.xml", b"<w:document/>"),
        ):
            info = zipfile.ZipInfo(name)
            info.external_attr = 0o100644 << 16
            archive.writestr(info, content)
    return buffer.getvalue()


def make_customer(telegram_id):
    return Customer.objects.create(
        telegram_id=telegram_id, display_name=f"مشتری {telegram_id}"
    )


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
        message_id=701,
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
def test_customer_replaces_revision_text_with_word_then_text_and_retains_history(
    settings, tmp_path, monkeypatch
):
    settings.PRIVATE_DOCUMENT_ROOT = tmp_path / "private-documents"
    word = make_docx()
    now = {"value": SUBMIT_AT}
    monkeypatch.setattr(clock, "now", lambda: now["value"])
    monkeypatch.setattr(
        "access.views.require_channel_membership", lambda _telegram_id: None
    )

    def download(_self, file_id, limit):
        assert file_id == "revision-word"
        return word, len(word)

    monkeypatch.setattr(TelegramAdapter, "download_file", download)
    customer = make_customer(103001)
    order = make_delivered_order(customer, "revision-amend-history-103001")
    factory = APIRequestFactory()

    submitted = post_update(
        factory,
        customer.telegram_id,
        {"kind": "callback", "text": f"revision:submit:{order.reference}", "revision_text": "نسخه اول"},
        "spec10-03-submit",
    )
    assert submitted.status_code == 200, submitted.data
    assert submitted.data["version"] == 1
    assert submitted.data["eligibility"] == "free"
    reference = submitted.data["reference"]

    now["value"] = DOCUMENT_AT
    document = post_update(
        factory,
        customer.telegram_id,
        {
            "kind": "callback",
            "text": f"revision:amend:{order.reference}:1",
            "text": "",
            "telegram_document": {
                "file_id": "revision-word",
                "file_size": len(word),
                "file_name": "revision.docx",
            },
        },
        "spec10-03-document",
    )
    assert document.status_code == 200, document.data
    assert document.data["version"] == 2
    assert document.data["eligibility"] == "free"
    assert document.data["fee"] == 0
    assert document.data["reference"] == reference
    assert document.data["submitted_at"] == SUBMIT_AT.isoformat()
    assert document.data["amended_at"] == DOCUMENT_AT.isoformat()

    now["value"] = FINAL_AT
    final = post_update(
        factory,
        customer.telegram_id,
        {
            "kind": "callback",
            "text": f"revision:amend:{order.reference}:2",
            "revision_text": "نسخه سوم نهایی",
        },
        "spec10-03-final",
    )
    assert final.status_code == 200, final.data
    assert final.data["version"] == 3
    assert final.data["eligibility"] == "free"
    assert final.data["fee"] == 0
    assert final.data["status"] == "awaiting_confirmation"
    assert final.data["reference"] == reference
    assert final.data["submitted_at"] == SUBMIT_AT.isoformat()
    assert final.data["amended_at"] == FINAL_AT.isoformat()

    revision = Revision.objects.get(reference=reference)
    assert revision.version == 3
    assert revision.submitted_at == SUBMIT_AT
    assert revision.eligibility == "free"
    assert revision.fee == 0
    assert revision.status == "awaiting_confirmation"
    assert revision.request_text == "نسخه سوم نهایی"
    assert revision.document_reference == ""

    versions = list(
        RevisionVersion.objects.filter(revision=revision).order_by("version")
    )
    assert [(entry.version, entry.submitted_at) for entry in versions] == [
        (1, SUBMIT_AT),
        (2, DOCUMENT_AT),
        (3, FINAL_AT),
    ]
    assert versions[0].request_text == "نسخه اول"
    assert versions[0].document_reference == ""
    assert versions[1].request_text == ""
    assert versions[1].document_reference != ""
    assert versions[2].request_text == "نسخه سوم نهایی"
    assert versions[2].document_reference == ""

    stored_document = FileReference.objects.get(
        reference=versions[1].document_reference
    )
    assert stored_document.order_id == order.pk
    assert stored_document.revision_id == revision.pk
    assert stored_document.purpose == "revision"
    assert stored_document.version == 2
    assert stored_document.size == len(word)
    assert stored_document.checksum == hashlib.sha256(word).hexdigest()

    history = post_update(
        factory,
        customer.telegram_id,
        {"kind": "callback", "text": "view:order_history"},
        "spec10-03-history",
    )
    assert history.status_code == 200
    assert "نسخه سوم نهایی" in history.data["message"]
