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
from rest_framework.test import APIRequestFactory  # noqa: E402

from access.models import Customer  # noqa: E402
from access.views import UpdateView  # noqa: E402
from orders.delivery import (  # noqa: E402
    first_confirmed_original_delivery,
    retrieve_order_archive,
)
from orders.documents import register_delivery_archive  # noqa: E402
from orders.models import DeliverySend, FileReference, Order  # noqa: E402
from outbox import clock  # noqa: E402
from outbox.telegram import TelegramError  # noqa: E402
from outbox.worker import process_outbox_work  # noqa: E402
from payments.models import PaymentObligation  # noqa: E402
from quotes.models import Quote  # noqa: E402
from revisions import services as revisions  # noqa: E402
from revisions.models import Revision  # noqa: E402

FIRST_SEND_AT = datetime.datetime(2026, 9, 20, 8, 30, tzinfo=datetime.UTC)
EARLIER_SEND_AT = datetime.datetime(2026, 10, 1, 9, 0, tzinfo=datetime.UTC)
SUBMIT_AT = datetime.datetime(2026, 10, 2, 12, 0, tzinfo=datetime.UTC)
CONFIRM_AT = datetime.datetime(2027, 1, 1, 10, 0, tzinfo=datetime.UTC)
NOW = datetime.datetime(2027, 1, 3, 9, 0, tzinfo=datetime.UTC)
ORIGINAL_REDELIVERY_AT = datetime.datetime(2027, 1, 3, 9, 10, tzinfo=datetime.UTC)
EARLIER_REDELIVERY_AT = datetime.datetime(2027, 1, 3, 9, 20, tzinfo=datetime.UTC)
REVISED_SEND_AT = datetime.datetime(2027, 1, 3, 10, 0, tzinfo=datetime.UTC)


class ScriptedTelegram:
    def __init__(self, script):
        self.script = list(script)
        self.uploads = []

    def send_document_bytes(self, chat_id, filename, content, *, caption=None):
        action = self.script.pop(0)
        if action == "ambiguous":
            raise TelegramError(
                "uncertain",
                ambiguous=True,
                reason="telegram_outcome_uncertain",
            )
        message_id, sent_at = action
        self.uploads.append((chat_id, filename, content, message_id, sent_at))
        return {
            "ok": True,
            "result": {
                "message_id": message_id,
                "date": int(sent_at.timestamp()),
            },
        }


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


def make_customer(telegram_id):
    return Customer.objects.create(
        telegram_id=telegram_id, display_name=f"مشتری {telegram_id}"
    )


def make_stored_archive(settings, order, reference, version, content, *, revision=None):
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
def test_confirmed_revised_delivery_closes_only_matching_revision_records_evidence_and_shows_version(
    settings, tmp_path, monkeypatch
):
    settings.PRIVATE_DOCUMENT_ROOT = tmp_path / "private-documents"
    monkeypatch.setattr(
        "outbox.worker.require_channel_membership", lambda _telegram_id: None
    )
    monkeypatch.setattr(
        "access.views.require_channel_membership", lambda _telegram_id: None
    )
    manager = get_user_model().objects.create_user(
        username="revision-complete-manager-105004",
        password="unused-password",
        is_staff=True,
        is_superuser=True,
    )
    customer = make_customer(105004)
    order = Order.objects.create(
        customer=customer,
        reference="revision-complete-105004",
        title="پایان‌نامه",
        researcher_name="پژوهشگر",
        offering="paper",
        state="delivered",
        intake_completed=True,
        version=3,
    )
    quote = Quote.objects.create(
        order=order, option="standard", total=400, duration=4
    )
    PaymentObligation.objects.create(
        quote=quote, kind="deposit", amount=200, status="paid"
    )
    PaymentObligation.objects.create(
        quote=quote, kind="final_payment", amount=200, status="paid"
    )
    original_bytes = paper_archive(b"ORIGINAL")
    original = make_stored_archive(
        settings, order, "original-complete-105004", 2, original_bytes
    )
    original_send = DeliverySend.objects.create(
        order=order,
        file_reference=original,
        version=2,
        recipient_telegram_id=customer.telegram_id,
        message_id=801,
        sent_at=FIRST_SEND_AT,
    )
    earlier_revision = Revision.objects.create(
        order=order,
        reference="rev-earlier-complete-105004",
        fee=0,
        status="delivered",
        eligibility="free",
        version=1,
        submitted_at=SUBMIT_AT,
        confirmed_at=CONFIRM_AT,
        due_at=CONFIRM_AT + datetime.timedelta(hours=96),
    )
    earlier_bytes = paper_archive(b"EARLIER")
    earlier_archive = make_stored_archive(
        settings,
        order,
        "earlier-complete-105004",
        3,
        earlier_bytes,
        revision=earlier_revision,
    )
    earlier_send = DeliverySend.objects.create(
        order=order,
        file_reference=earlier_archive,
        version=3,
        recipient_telegram_id=customer.telegram_id,
        message_id=802,
        sent_at=EARLIER_SEND_AT,
    )
    current_revision = Revision.objects.create(
        order=order,
        reference="rev-current-complete-105004",
        fee=350,
        status="confirmed",
        eligibility="paid",
        version=1,
        submitted_at=SUBMIT_AT,
        confirmed_at=CONFIRM_AT,
        due_at=CONFIRM_AT + datetime.timedelta(hours=96),
    )
    revised_bytes = paper_archive(b"REVISED")
    revised = register_delivery_archive(
        order.pk,
        content=revised_bytes,
        filename="revised.zip",
        expected_version=3,
        actor=manager,
        correlation_key="spec10-05-complete-archive",
        revision=current_revision,
    )
    order.refresh_from_db()
    assert order.version == 4
    revisions.mark_revision_ready(
        current_revision.pk,
        reviewed_version=4,
        actor=manager,
        correlation_key="spec10-05-complete-ready",
    )
    from outbox.models import OutboxWork

    release_work = OutboxWork.objects.get(
        effect_key=f"release:{order.reference}:v4"
    )

    original_redelivery = retrieve_order_archive(
        customer,
        order.reference,
        original.reference,
        telegram=ScriptedTelegram([(901, ORIGINAL_REDELIVERY_AT)]),
        now=NOW,
    )
    assert original_redelivery["status"] == "delivered"
    earlier_redelivery = retrieve_order_archive(
        customer,
        order.reference,
        earlier_archive.reference,
        telegram=ScriptedTelegram([(902, EARLIER_REDELIVERY_AT)]),
        now=NOW,
    )
    assert earlier_redelivery["status"] == "delivered"
    current_revision.refresh_from_db()
    assert current_revision.status == "confirmed"
    assert not DeliverySend.objects.filter(
        order=order, file_reference=revised
    ).exists()

    telegram = ScriptedTelegram([(903, REVISED_SEND_AT)])
    completed = process_outbox_work(
        release_work.id,
        telegram=telegram,
        now=NOW + datetime.timedelta(minutes=30),
    )
    assert completed.status == "completed"
    assert telegram.uploads[0][0] == customer.telegram_id
    assert telegram.uploads[0][2] == revised_bytes
    current_revision.refresh_from_db()
    assert current_revision.status == "delivered"
    evidence = DeliverySend.objects.get(order=order, file_reference=revised)
    assert evidence.version == 4
    assert evidence.recipient_telegram_id == customer.telegram_id
    assert evidence.message_id == 903
    assert evidence.sent_at == REVISED_SEND_AT
    assert evidence.file_reference.revision_id == current_revision.pk

    earlier_revision.refresh_from_db()
    assert earlier_revision.status == "delivered"
    original_send.refresh_from_db()
    earlier_send.refresh_from_db()
    assert (original_send.message_id, original_send.sent_at) == (
        801,
        FIRST_SEND_AT,
    )
    assert (earlier_send.message_id, earlier_send.sent_at) == (
        802,
        EARLIER_SEND_AT,
    )
    first = first_confirmed_original_delivery(order)
    assert first.pk == original_send.pk
    assert first.message_id == 801
    assert first.sent_at == FIRST_SEND_AT

    replay_telegram = ScriptedTelegram([])
    replayed = process_outbox_work(
        release_work.id,
        telegram=replay_telegram,
        now=NOW + datetime.timedelta(hours=1),
    )
    assert replayed.status == "completed"
    assert replay_telegram.uploads == []
    assert DeliverySend.objects.filter(
        order=order, file_reference=revised
    ).count() == 1
    current_revision.refresh_from_db()
    assert current_revision.status == "delivered"

    client = Client()
    client.force_login(manager)
    change_page = client.get(
        reverse(
            "admin:revisions_revision_change", args=[current_revision.pk]
        )
    )
    assert change_page.status_code == 200
    html = change_page.content.decode()
    assert "Delivery evidence" in html
    assert "903" in html
    assert "v4" in html

    factory = APIRequestFactory()
    history = post_update(
        factory,
        customer.telegram_id,
        {"kind": "callback", "text": "view:order_history"},
        "spec10-05-complete-history",
    )
    assert history.status_code == 200, history.data
    assert "نسخه تحویل‌شده: 4" in history.data["message"]
