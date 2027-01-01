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

from access.membership import (  # noqa: E402
    ChannelMembershipRequired,
    MembershipCheckUnavailable,
)
from access.models import Customer  # noqa: E402
from access.views import UpdateView  # noqa: E402
from orders.models import DeliverySend, FileReference, Order  # noqa: E402
from outbox import clock  # noqa: E402
from outbox.telegram import TelegramAdapter  # noqa: E402
from revisions.models import Revision, RevisionVersion  # noqa: E402

FIRST_SEND_AT = datetime.datetime(2026, 9, 22, 8, 30, tzinfo=datetime.UTC)
SUBMIT_AT = datetime.datetime(2026, 10, 1, 12, 0, tzinfo=datetime.UTC)
AMEND_AT = datetime.datetime(2026, 10, 2, 12, 0, tzinfo=datetime.UTC)
MAX_UPLOAD_SIZE = 20_000_000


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
        message_id=703,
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
def test_amendment_rechecks_access_and_rejects_invalid_content_without_losing_prior_version(
    settings, tmp_path, monkeypatch
):
    settings.PRIVATE_DOCUMENT_ROOT = tmp_path / "private-documents"
    word = make_docx()
    script = b"#!/bin/sh\necho unsafe\n"
    files = {"word": word, "script": script}

    def download(_self, file_id, limit):
        if file_id == "oversized":
            return word, MAX_UPLOAD_SIZE + 1
        return files[file_id], len(files[file_id])

    monkeypatch.setattr(TelegramAdapter, "download_file", download)
    now = {"value": SUBMIT_AT}
    monkeypatch.setattr(clock, "now", lambda: now["value"])
    membership = {"mode": "member"}

    def membership_check(_telegram_id):
        if membership["mode"] == "left":
            raise ChannelMembershipRequired("https://t.me/channel")
        if membership["mode"] == "timeout":
            raise MembershipCheckUnavailable()
        return None

    monkeypatch.setattr(
        "access.views.require_channel_membership", membership_check
    )
    customer = make_customer(103003)
    foreign = make_customer(103004)
    order = make_delivered_order(customer, "revision-amend-access-103003")
    other = make_delivered_order(customer, "revision-amend-other-103003")
    other_doc = make_docx()
    other_path = tmp_path / "private-documents" / "other-order-document"
    other_path.parent.mkdir(parents=True, exist_ok=True)
    other_path.write_bytes(other_doc)
    foreign_file = FileReference.objects.create(
        order=other,
        reference="other-order-revision-file-103003",
        purpose="revision",
        available=True,
        storage_path=str(other_path),
        checksum=hashlib.sha256(other_doc).hexdigest(),
        size=len(other_doc),
        version=1,
    )
    factory = APIRequestFactory()

    submitted = post_update(
        factory,
        customer.telegram_id,
        {
            "kind": "callback",
            "text": f"revision:submit:{order.reference}",
            "revision_text": "متن اولیه",
        },
        "spec10-03-access-submit",
    )
    assert submitted.status_code == 200, submitted.data
    reference = submitted.data["reference"]
    revision = Revision.objects.get(reference=reference)

    now["value"] = AMEND_AT
    membership["mode"] = "left"
    left = post_update(
        factory,
        customer.telegram_id,
        {
            "kind": "callback",
            "text": f"revision:amend:{order.reference}:1",
            "revision_text": "اصلاحیه بدون عضویت",
        },
        "spec10-03-access-left",
    )
    assert left.status_code == 403
    assert left.data["reason"] == "channel_membership_required"
    membership["mode"] = "timeout"
    timeout = post_update(
        factory,
        customer.telegram_id,
        {
            "kind": "callback",
            "text": f"revision:amend:{order.reference}:1",
            "revision_text": "اصلاحیه نامشخص",
        },
        "spec10-03-access-timeout",
    )
    assert timeout.status_code == 503
    assert timeout.data["reason"] == "membership_check_unavailable"
    membership["mode"] = "member"

    foreign_attempt = post_update(
        factory,
        foreign.telegram_id,
        {
            "kind": "callback",
            "text": f"revision:amend:{order.reference}:1",
            "revision_text": "اصلاحیه مهمان",
        },
        "spec10-03-access-foreign",
    )
    assert foreign_attempt.status_code == 404

    revision.refresh_from_db()
    assert revision.version == 1
    assert revision.request_text == "متن اولیه"
    assert RevisionVersion.objects.filter(revision=revision).count() == 1

    rejected = [
        (
            {"kind": "callback", "text": f"revision:amend:{order.reference}:1", "revision_text": "   "},
            "spec10-03-invalid-blank",
            400,
            "invalid_revision_content",
        ),
        (
            {
                "kind": "callback",
                "text": f"revision:amend:{order.reference}:1",
                "telegram_document": {
                    "file_id": "script",
                    "file_size": len(script),
                    "file_name": "revision.docx",
                },
            },
            "spec10-03-invalid-word",
            400,
            "invalid_document",
        ),
        (
            {
                "kind": "callback",
                "text": f"revision:amend:{order.reference}:1",
                "telegram_document": {
                    "file_id": "oversized",
                    "file_size": MAX_UPLOAD_SIZE + 1,
                    "file_name": "revision.docx",
                },
            },
            "spec10-03-invalid-size",
            400,
            "document_too_large",
        ),
        (
            {
                "kind": "callback",
                "text": f"revision:amend:{order.reference}:1",
                "file_reference": foreign_file.reference,
            },
            "spec10-03-invalid-foreign-file",
            400,
            "invalid_document",
        ),
    ]
    for body, retry_key, status, reason in rejected:
        response = post_update(factory, customer.telegram_id, body, retry_key)
        assert response.status_code == status, response.data
        assert response.data["reason"] == reason
        assert foreign_file.reference not in str(response.data)
        revision.refresh_from_db()
        assert revision.version == 1
        assert revision.request_text == "متن اولیه"
        assert revision.document_reference == ""
        assert RevisionVersion.objects.filter(revision=revision).count() == 1
    assert not RevisionVersion.objects.filter(
        revision=revision, version__gt=1
    ).exists()
    foreign_file.refresh_from_db()
    assert foreign_file.revision_id is None
    assert foreign_file.version == 1

    same_order_doc = make_docx()
    same_order_path = tmp_path / "private-documents" / "same-order-document"
    same_order_path.parent.mkdir(parents=True, exist_ok=True)
    same_order_path.write_bytes(same_order_doc)
    same_order_file = FileReference.objects.create(
        order=order,
        reference="same-order-revision-file-103003",
        purpose="revision",
        available=True,
        storage_path=str(same_order_path),
        checksum=hashlib.sha256(same_order_doc).hexdigest(),
        size=len(same_order_doc),
        version=1,
    )
    accepted = post_update(
        factory,
        customer.telegram_id,
        {
            "kind": "callback",
            "text": f"revision:amend:{order.reference}:1",
            "file_reference": same_order_file.reference,
        },
        "spec10-03-valid-file",
    )
    assert accepted.status_code == 200, accepted.data
    assert accepted.data["version"] == 2
    revision.refresh_from_db()
    same_order_file.refresh_from_db()
    assert revision.version == 2
    assert revision.document_reference == same_order_file.reference
    assert revision.request_text == ""
    assert same_order_file.revision_id == revision.pk
    assert same_order_file.version == 2
    assert list(
        RevisionVersion.objects.filter(revision=revision)
        .order_by("version")
        .values_list("version", "request_text", "document_reference")
    ) == [
        (1, "متن اولیه", ""),
        (2, "", same_order_file.reference),
    ]
