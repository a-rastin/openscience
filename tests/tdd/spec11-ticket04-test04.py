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
from orders.delivery import (  # noqa: E402
    DeliveryRejected,
    deliver_order_archive,
)
from orders.models import (  # noqa: E402
    DeliveryAttempt,
    DeliverySend,
    FileReference,
    Order,
)
from outbox import clock  # noqa: E402
from outbox.models import OutboxWork  # noqa: E402
from outbox.telegram import TelegramError  # noqa: E402
from outbox.worker import process_outbox_work  # noqa: E402
from payments.models import PaymentObligation  # noqa: E402
from quotes.models import Quote  # noqa: E402

NOW = datetime.datetime(2027, 1, 2, 10, 0, tzinfo=datetime.UTC)
PDF_MAIN = b"%PDF-1.4\nMAIN-110404\n%%EOF\n"
PDF_SLIDES = b"%PDF-1.4\nSLIDES-110404\n%%EOF\n"
SLIDES_HTML = b"<!DOCTYPE html><html><body>slides 110404</body></html>"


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


class AmbiguousTelegram:
    def send_document_bytes(self, chat_id, filename, content, *, caption=None):
        raise TelegramError(
            "uncertain",
            ambiguous=True,
            reason="telegram_outcome_uncertain",
        )


class ConfirmTelegram:
    def __init__(self):
        self.uploads = []

    def send_document_bytes(self, chat_id, filename, content, *, caption=None):
        self.uploads.append((chat_id, filename, content))
        return {
            "ok": True,
            "result": {
                "message_id": 404,
                "date": int(NOW.timestamp()),
            },
        }


@pytest.mark.django_db
def test_delivery_upload_ready_gate_and_controlled_recovery_are_reachable_from_order_detail(
    settings, tmp_path, monkeypatch
):
    settings.PRIVATE_DOCUMENT_ROOT = tmp_path / "private-documents"
    root = settings.PRIVATE_DOCUMENT_ROOT
    root.mkdir(parents=True)
    manager = get_user_model().objects.create_user(
        username="manager-110404",
        password="unused-password",
        is_staff=True,
        is_superuser=True,
    )
    customer = Customer.objects.create(
        telegram_id=110404, display_name="Delivery Customer 110404"
    )
    order = Order.objects.create(
        customer=customer,
        reference="delivery-detail-110404",
        title="Delivery title 110404",
        researcher_name="Researcher",
        state="accepted",
        offering="thesis_proposal",
        version=1,
        intake_completed=True,
    )
    quote = Quote.objects.create(
        order=order, option="rush", total=850, duration=3
    )
    PaymentObligation.objects.create(
        quote=quote, kind="deposit", amount=425, status="paid"
    )
    final_payment = PaymentObligation.objects.create(
        quote=quote, kind="final_payment", amount=425, status="unpaid"
    )
    client = Client()
    client.force_login(manager)
    detail_url = reverse("admin:orders_order_change", args=[order.pk])
    upload_url = reverse(
        "admin:orders_order_upload_archive", args=[order.pk]
    )
    detail = client.get(detail_url, secure=True)
    assert detail.status_code == 200
    assert f'href="{upload_url}"' in detail.content.decode()

    upload_page = client.get(upload_url, secure=True)
    assert upload_page.status_code == 200
    missing_slides = client.post(
        upload_url,
        {
            "expected_version": "1",
            "correlation_key": "delivery-missing-slides-110404",
            "archive": SimpleUploadedFile(
                "missing-slides.zip",
                make_zip(
                    [("main.pdf", PDF_MAIN), ("main.docx", make_docx())]
                ),
            ),
        },
        secure=True,
    )
    assert missing_slides.status_code == 400
    missing_html = missing_slides.content.decode()
    assert "slides PDF" in missing_html
    assert "slides HTML" in missing_html
    assert not FileReference.objects.filter(order=order).exists()

    missing_docx = client.post(
        upload_url,
        {
            "expected_version": "1",
            "correlation_key": "delivery-missing-docx-110404",
            "archive": SimpleUploadedFile(
                "missing-docx.zip",
                make_zip(
                    [
                        ("main.pdf", PDF_MAIN),
                        ("slides.pdf", PDF_SLIDES),
                        ("slides.html", SLIDES_HTML),
                    ]
                ),
            ),
        },
        secure=True,
    )
    assert missing_docx.status_code == 400
    assert "main DOCX" in missing_docx.content.decode()

    valid_archive = make_zip(
        [
            ("main.pdf", PDF_MAIN),
            ("main.docx", make_docx()),
            ("slides.pdf", PDF_SLIDES),
            ("slides.html", SLIDES_HTML),
        ]
    )
    uploaded = client.post(
        upload_url,
        {
            "expected_version": "1",
            "correlation_key": "delivery-archive-110404",
            "reason": "Delivery review",
            "archive": SimpleUploadedFile("delivery.zip", valid_archive),
        },
        secure=True,
    )
    assert uploaded.status_code == 302
    order.refresh_from_db()
    assert order.version == 2
    stored = FileReference.objects.get(order=order, purpose="archive")
    assert stored.checksum == hashlib.sha256(valid_archive).hexdigest()
    assert stored.available is True

    ready_url = reverse("admin:orders_order_mark_ready", args=[order.pk])
    detail_after_upload = client.get(detail_url, secure=True)
    assert f'href="{ready_url}"' in detail_after_upload.content.decode()
    ready_page = client.get(ready_url, secure=True)
    assert ready_page.status_code == 200
    ready = client.post(
        ready_url,
        {
            "expected_version": "2",
            "correlation_key": "delivery-ready-110404",
            "reason": "Files complete",
        },
        secure=True,
    )
    assert ready.status_code == 302
    order.refresh_from_db()
    assert order.state == "ready_for_final_payment"
    assert order.version == 2
    final_payment.refresh_from_db()
    assert final_payment.status == "unpaid"
    assert not OutboxWork.objects.filter(
        work_type="file_release", payload__order_reference=order.reference
    ).exists()
    assert not DeliverySend.objects.filter(order=order).exists()

    monkeypatch.setattr("outbox.worker.require_channel_membership", lambda _id: None)
    order.state = "paid_awaiting_delivery"
    order.save(update_fields=["state"])
    with pytest.raises(DeliveryRejected, match="release_ineligible"):
        deliver_order_archive(
            order_reference=order.reference,
            document_reference=stored.reference,
            target_version=stored.version,
            telegram=ConfirmTelegram(),
            now=NOW,
            membership_check=lambda _id: None,
        )
    assert not DeliveryAttempt.objects.filter(order=order).exists()

    final_payment.status = "paid"
    final_payment.save(update_fields=["status"])
    work = OutboxWork.objects.create(
        work_type="file_release",
        effect_key=f"release:{order.reference}:v{order.version}",
        target_version=order.version,
        payload={
            "order_reference": order.reference,
            "telegram_id": customer.telegram_id,
            "document_reference": stored.reference,
        },
    )
    uncertain = process_outbox_work(
        work.id, telegram=AmbiguousTelegram(), now=NOW
    )
    assert uncertain.status == "uncertain"
    attempt = DeliveryAttempt.objects.get(order=order)
    assert attempt.status == "uncertain"

    uncertain_detail = client.get(detail_url, secure=True)
    uncertain_html = uncertain_detail.content.decode()
    assert "Delivery attempts" in uncertain_html
    resend_url = reverse(
        "admin:orders_deliveryattempt_resend", args=[attempt.pk]
    )
    assert f'href="{resend_url}"' in uncertain_html
    assert "Controlled resend" in uncertain_html

    confirm_telegram = ConfirmTelegram()
    monkeypatch.setattr(
        "orders.delivery.TelegramAdapter", lambda: confirm_telegram
    )
    monkeypatch.setattr(
        "orders.delivery.require_channel_membership", lambda _id: None
    )
    resend_page = client.get(resend_url, secure=True)
    assert resend_page.status_code == 200
    recovered = client.post(
        resend_url,
        {
            "correlation_key": "delivery-resend-110404",
            "reason": "Recover failed delivery",
        },
        secure=True,
    )
    assert recovered.status_code == 302
    attempts = list(
        DeliveryAttempt.objects.filter(order=order).order_by("id")
    )
    assert [(item.status, item.kind) for item in attempts] == [
        ("uncertain", "initial"),
        ("confirmed", "resend"),
    ]
    assert attempts[1].source_attempt_id == attempt.pk
    order.refresh_from_db()
    assert order.state == "delivered"
    assert DeliverySend.objects.filter(order=order).count() == 1
    assert confirm_telegram.uploads[0][2] == valid_archive
    action = ManagerAction.objects.get(
        correlation_key="delivery-resend-110404"
    )
    assert action.operation == "resend_delivery_attempt"
    assert action.target_type == "delivery_attempt"
    assert action.target_id == str(attempt.pk)
    serialized = str({"before": action.before, "after": action.after})
    assert str(stored.storage_path) not in serialized
    assert stored.checksum not in serialized
