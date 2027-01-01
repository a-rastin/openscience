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


def assert_keyboard_fits_telegram(result):
    if hasattr(result, "data"):
        result = result.data
    _, markup = _render(result)
    if markup is None:
        return 0
    callbacks = [
        button.callback_data
        for row in markup.inline_keyboard
        for button in row
        if button.callback_data is not None
    ]
    for callback_data in callbacks:
        assert (
            1 <= len(callback_data.encode("utf-8")) <= 64
        ), callback_data
    return len(callbacks)


@pytest.mark.django_db
def test_every_generated_keyboard_keeps_callback_data_within_telegram_limit(
    settings, tmp_path
):
    settings.PRIVATE_DOCUMENT_ROOT = tmp_path / "private-documents"
    from access.views import (
        _menu_response,
        _order_history_response,
        view_response,
    )
    from catalog.models import Degree, Offering
    from orders.intake import OFFERING_STEPS, intake_view
    from orders.models import IntakeDraft
    from payments.services import start_top_up
    from quotes.models import PriceOffer
    from quotes.services import price_offer_view
    from wallet.services import wallet_view

    checked = 0
    checked += assert_keyboard_fits_telegram(_menu_response())
    for key in (
        "thesis_proposal",
        "research_proposal",
        "proposal_editing",
        "thesis",
        "thesis_editing",
        "paper",
    ):
        Offering.objects.get_or_create(
            key=key, defaults={"title": key, "position": 0}
        )
    Degree.objects.get_or_create(
        key="clinical_subspecialty",
        defaults={"title": "Subspecialty", "position": 1},
    )
    menu_customer = make_customer(990910)
    checked += assert_keyboard_fits_telegram(
        view_response("shop", menu_customer)
    )
    checked += assert_keyboard_fits_telegram(wallet_view(menu_customer))
    checked += assert_keyboard_fits_telegram(
        start_top_up(menu_customer, "100")
    )

    history_customer = make_customer(990911)
    history_orders = []
    for index in range(11):
        history_orders.append(
            Order.objects.create(
                customer=history_customer,
                reference=f"history-990911-{index:02d}",
                title=f"Order {index}",
                researcher_name="Researcher",
                offering="paper",
                state="awaiting_selection",
                intake_completed=True,
            )
        )
    history = _order_history_response(history_customer, None)
    checked += assert_keyboard_fits_telegram(history)
    next_buttons = [
        button
        for button in history.data["buttons"]
        if button["action"].startswith("view:order_history:")
    ]
    assert len(next_buttons) == 1
    cursor = next_buttons[0]["action"].split(":", 2)[2]
    checked += assert_keyboard_fits_telegram(
        _order_history_response(history_customer, cursor)
    )

    detail_customer = make_customer(990912)
    for state, offering in (
        ("awaiting_selection", "thesis_proposal"),
        ("awaiting_deposit", "paper"),
        ("ready_for_final_payment", "paper"),
        ("paid_awaiting_delivery", "paper"),
        ("delivered", "paper"),
    ):
        order = Order.objects.create(
            customer=detail_customer,
            reference=f"detail-990912-{state}",
            title="Detail order",
            researcher_name="Researcher",
            offering=offering,
            state=state,
            intake_completed=True,
            version=2,
        )
        if state in {"paid_awaiting_delivery", "delivered"}:
            FileReference.objects.create(
                order=order,
                reference=state.encode().hex().ljust(64, "0"),
                purpose="archive",
                available=True,
                version=order.version,
            )
        detail = order_detail(detail_customer, order.reference)
        checked += assert_keyboard_fits_telegram(detail)

    intake_customer = make_customer(990913)
    counter = 0
    for offering_key, steps in OFFERING_STEPS.items():
        for step in [*steps, "consent"]:
            counter += 1
            order = Order.objects.create(
                customer=intake_customer,
                reference=f"intake-990913-order-{counter}",
                title="",
                offering=offering_key,
                state="intake",
                version=2,
                intake_completed=False,
            )
            draft = IntakeDraft.objects.create(
                customer=intake_customer,
                order=order,
                reference=f"intake990913-{counter:02d}",
                offering=offering_key,
                current_step=step,
                version=2,
                status="completed",
            )
            checked += assert_keyboard_fits_telegram(intake_view(draft))

    offer_order = Order.objects.create(
        customer=detail_customer,
        reference="offer-order-990912",
        title="Offer order",
        offering="paper",
        state="awaiting_selection",
        intake_completed=True,
    )
    offer = PriceOffer.objects.create(
        order=offer_order,
        reference="d" * 22,
        standard_total=400,
        standard_days=4,
        rush_total=600,
        rush_days=2,
    )
    checked += assert_keyboard_fits_telegram(
        price_offer_view(detail_customer, offer.reference)
    )

    assert checked > 20
