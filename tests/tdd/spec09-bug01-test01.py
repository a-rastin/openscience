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
from rest_framework.test import APIRequestFactory  # noqa: E402

from access.models import Customer  # noqa: E402
from access.views import UpdateView  # noqa: E402
from bot.handlers import _render  # noqa: E402
from orders.documents import register_delivery_archive  # noqa: E402
from orders.models import FileReference, Order  # noqa: E402
from orders.services import order_detail  # noqa: E402
from outbox.models import OutboxWork  # noqa: E402
from payments.models import PaymentObligation  # noqa: E402
from quotes.models import Quote  # noqa: E402

ARCHIVE_BYTES = b"PK\x03\x04spec-09-bug-01-archive"


class RecordingTelegram:
    def __init__(self):
        self.uploads = []

    def send_document_bytes(self, chat_id, filename, content, *, caption=None):
        self.uploads.append((chat_id, filename, content, caption))
        return {
            "ok": True,
            "result": {
                "message_id": 500 + len(self.uploads),
                "date": int(
                    datetime.datetime(
                        2027, 3, 1, 12, 0, tzinfo=datetime.UTC
                    ).timestamp()
                ),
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


def paper_archive():
    return make_zip(
        [
            (
                "main.pdf",
                b"%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n"
                b"main\n%%EOF\n",
            ),
            ("main.docx", make_docx()),
        ]
    )


def make_customer(telegram_id):
    return Customer.objects.create(
        telegram_id=telegram_id, display_name=f"Customer {telegram_id}"
    )


def make_manager(username):
    return get_user_model().objects.create_user(
        username=username,
        password="unused",
        is_staff=True,
        is_superuser=True,
    )


def make_paid_order(customer, reference):
    order = Order.objects.create(
        customer=customer,
        reference=reference,
        title="Private archive order",
        researcher_name="Researcher",
        offering="paper",
        state="accepted",
        intake_completed=True,
        version=1,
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
    return order


def make_event_work(order, document):
    return OutboxWork.objects.create(
        work_type="file_release",
        effect_key=f"release:{order.reference}:v{order.version}",
        target_version=order.version,
        payload={
            "order_reference": order.reference,
            "telegram_id": order.customer.telegram_id,
            "document_reference": document.reference,
        },
    )


def post_callback(factory, sender_id, action, retry_key):
    view = UpdateView.as_view()
    request = factory.post(
        "/private/v1/updates/",
        data={
            "display_name": f"Customer {sender_id}",
            "chat_type": "private",
            "kind": "callback",
            "text": action,
        },
        format="json",
        HTTP_AUTHORIZATION=f"Bearer {os.environ['BOT_API_TOKEN']}",
        HTTP_X_TELEGRAM_SENDER_ID=str(sender_id),
        HTTP_IDEMPOTENCY_KEY=retry_key,
    )
    return view(request)


@pytest.mark.django_db
def test_retrieval_keyboard_fits_callback_limit_and_resolves_owner_only(
    settings, tmp_path, monkeypatch
):
    settings.PRIVATE_DOCUMENT_ROOT = tmp_path / "private-documents"
    manager = make_manager("builder-bug01")
    customer = make_customer(990901)
    foreign = make_customer(990902)
    order = make_paid_order(customer, "bug01-retrieval-990901")
    archive_bytes = paper_archive()
    archive = register_delivery_archive(
        order.pk,
        content=archive_bytes,
        filename="bug01.zip",
        expected_version=1,
        actor=manager,
        correlation_key="bug01-archive-990901",
    )
    assert len(archive.reference) == 64
    order.refresh_from_db()
    order.state = "paid_awaiting_delivery"
    order.save(update_fields=["state"])
    make_event_work(order, archive)

    detail = order_detail(customer, order.reference)
    file_buttons = [
        button
        for button in detail["buttons"]
        if button["action"].startswith("file:")
    ]
    assert len(file_buttons) == 1
    action = file_buttons[0]["action"]
    assert 1 <= len(action.encode("utf-8")) <= 64
    assert archive.reference not in action

    message, markup = _render(detail)
    callback_values = [
        button.callback_data
        for row in markup.inline_keyboard
        for button in row
        if button.callback_data is not None
    ]
    assert callback_values == [action]
    for callback_data in callback_values:
        assert 1 <= len(callback_data.encode("utf-8")) <= 64

    monkeypatch.setattr(
        "access.views.require_channel_membership", lambda _telegram_id: None
    )
    monkeypatch.setattr(
        "orders.delivery.require_channel_membership",
        lambda _telegram_id: None,
    )
    monkeypatch.setattr(
        "outbox.worker.require_channel_membership",
        lambda _telegram_id: None,
    )
    telegram = RecordingTelegram()
    monkeypatch.setattr(
        "orders.delivery.TelegramAdapter", lambda: telegram
    )
    factory = APIRequestFactory()

    response = post_callback(factory, customer.telegram_id, action, "bug01-owner")

    assert response.status_code == 200
    assert telegram.uploads == [
        (customer.telegram_id, f"{order.reference}.zip", archive_bytes, None)
    ]
    assert FileReference.objects.get(pk=archive.pk).reference == archive.reference

    foreign_response = post_callback(
        factory, foreign.telegram_id, action, "bug01-foreign"
    )
    assert foreign_response.status_code == 404
    assert len(telegram.uploads) == 1
