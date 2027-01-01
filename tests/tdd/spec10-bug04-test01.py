import asyncio
import datetime
import os

import pytest

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "openscience.test_settings")

import django

django.setup()

from aiogram import Bot  # noqa: E402
from aiogram.client.session.base import BaseSession  # noqa: E402
from aiogram.methods import AnswerCallbackQuery, SendMessage  # noqa: E402
from aiogram.types import (  # noqa: E402
    CallbackQuery,
    Chat,
    InlineKeyboardMarkup,
    Message,
)
from rest_framework.test import APIRequestFactory  # noqa: E402

from access.models import Customer  # noqa: E402
from access.views import UpdateView  # noqa: E402
from orders.models import DeliverySend, FileReference, Order  # noqa: E402
from outbox import clock  # noqa: E402
from revisions.models import Revision  # noqa: E402

FIRST_SEND_AT = datetime.datetime(2026, 9, 22, 8, 30, tzinfo=datetime.UTC)
NOW = datetime.datetime(2027, 1, 1, 9, 30, tzinfo=datetime.UTC)
SUBMIT_AT = datetime.datetime(2026, 10, 1, 12, 0, tzinfo=datetime.UTC)
TELEGRAM_MESSAGE_LIMIT = 4096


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
        message_id=741,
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


def revision_view_button(body, revision_reference):
    return next(
        (
            button
            for button in body.get("buttons", [])
            if button["action"] == f"revision:view:{revision_reference}"
        ),
        None,
    )


@pytest.mark.django_db
def test_long_revisions_show_bounded_previews_and_complete_view_action(
    settings, tmp_path, monkeypatch
):
    settings.PRIVATE_DOCUMENT_ROOT = tmp_path / "private-documents"
    monkeypatch.setattr(
        "access.views.require_channel_membership", lambda _telegram_id: None
    )
    monkeypatch.setattr(clock, "now", lambda: SUBMIT_AT)
    customer = make_customer(104401)
    first_order = make_delivered_order(
        customer, "revision-long-bug04-104401-first"
    )
    second_order = make_delivered_order(
        customer, "revision-long-bug04-104401-second"
    )
    first_text = ("متن اصلاحیه " * 400)[: TELEGRAM_MESSAGE_LIMIT - 1] + "ا"
    second_text = ("توضیح بلند " * 400)[: TELEGRAM_MESSAGE_LIMIT - 1] + "ب"
    assert len(first_text) == TELEGRAM_MESSAGE_LIMIT
    assert len(second_text) == TELEGRAM_MESSAGE_LIMIT
    factory = APIRequestFactory()

    first_submission = post_update(
        factory,
        customer.telegram_id,
        {
            "kind": "callback",
            "text": f"revision:submit:{first_order.reference}",
            "revision_text": first_text,
        },
        "spec10-bug04-first-submit",
    )
    assert first_submission.status_code == 200, first_submission.data
    second_submission = post_update(
        factory,
        customer.telegram_id,
        {
            "kind": "callback",
            "text": f"revision:submit:{second_order.reference}",
            "revision_text": second_text,
        },
        "spec10-bug04-second-submit",
    )
    assert second_submission.status_code == 200, second_submission.data
    first_reference = first_submission.data["reference"]
    second_reference = second_submission.data["reference"]
    assert Revision.objects.get(reference=first_reference).request_text == first_text
    assert (
        Revision.objects.get(reference=second_reference).request_text
        == second_text
    )

    history = post_update(
        factory,
        customer.telegram_id,
        {"kind": "callback", "text": "view:order_history"},
        "spec10-bug04-history",
    )
    assert history.status_code == 200, history.data
    history_message = history.data["message"]
    assert len(history_message) <= TELEGRAM_MESSAGE_LIMIT
    assert first_text not in history_message
    assert second_text not in history_message
    assert first_text[:80] in history_message
    assert second_text[:80] in history_message
    for reference in (first_reference, second_reference):
        button = revision_view_button(history.data, reference)
        assert button is not None
        assert len(button["action"].encode("utf-8")) <= 64

    detail = post_update(
        factory,
        customer.telegram_id,
        {"kind": "callback", "text": f"order:{first_order.reference}"},
        "spec10-bug04-detail",
    )
    assert detail.status_code == 200, detail.data
    assert len(detail.data["message"]) <= TELEGRAM_MESSAGE_LIMIT
    assert first_text not in detail.data["message"]
    assert first_text[:80] in detail.data["message"]
    detail_button = revision_view_button(detail.data, first_reference)
    assert detail_button is not None

    complete = post_update(
        factory,
        customer.telegram_id,
        {"kind": "callback", "text": detail_button["action"]},
        "spec10-bug04-complete",
    )
    assert complete.status_code == 200, complete.data
    assert first_text in complete.data["message"]


class RecordingTelegramSession(BaseSession):
    def __init__(self):
        super().__init__()
        self.calls = []

    async def close(self):
        pass

    async def make_request(self, bot, method, timeout=None):
        self.calls.append(method)
        if isinstance(method, SendMessage):
            return Message(
                message_id=len(self.calls),
                date=NOW,
                chat=Chat(id=method.chat_id, type="private"),
                text=method.text,
            )
        if isinstance(method, AnswerCallbackQuery):
            return True
        raise AssertionError(f"unexpected Telegram method: {method!r}")

    async def stream_content(self, *args, **kwargs):
        yield b""


class StaticBackend:
    def __init__(self, result):
        self.result = result

    async def acknowledge(self, sender_id, kind, text, **kwargs):
        return self.result


def private_message(bot, *, message_id, sender_id, text):
    return Message.model_validate(
        {
            "message_id": message_id,
            "date": NOW,
            "chat": {"id": sender_id, "type": "private"},
            "from": {"id": sender_id, "is_bot": False, "first_name": "مشتری"},
            "text": text,
        },
        context={"bot": bot},
    )


def private_callback(bot, *, callback_id, sender_id, data):
    return CallbackQuery.model_validate(
        {
            "id": callback_id,
            "from": {"id": sender_id, "is_bot": False, "first_name": "مشتری"},
            "chat_instance": f"chat-instance-{callback_id}",
            "message": private_message(
                bot, message_id=91, sender_id=sender_id, text="/start"
            ).model_dump(),
            "data": data,
        },
        context={"bot": bot},
    )


def test_telegram_adapter_splits_oversized_messages(monkeypatch):
    from outbox.telegram import TelegramAdapter

    adapter = TelegramAdapter(
        base_url="https://telegram.invalid", token="test-token"
    )
    calls = []

    def fake_post(method, payload):
        calls.append((method, payload))
        return {"ok": True, "result": {"message_id": len(calls)}}

    monkeypatch.setattr(adapter, "_post", fake_post)
    long_text = "سلام " * 1500

    response = adapter.send_message(104403, long_text)

    assert len(calls) > 1
    assert all(method == "sendMessage" for method, _ in calls)
    assert all(
        len(payload["text"]) <= TELEGRAM_MESSAGE_LIMIT
        for _, payload in calls
    )
    assert "".join(payload["text"] for _, payload in calls) == long_text
    assert all(payload["chat_id"] == 104403 for _, payload in calls)
    assert response == {"ok": True, "result": {"message_id": len(calls)}}


@pytest.mark.django_db
def test_maximum_length_revisions_produce_valid_telegram_messages(
    settings, tmp_path, monkeypatch
):
    from bot.handlers import handle_callback

    settings.PRIVATE_DOCUMENT_ROOT = tmp_path / "private-documents"
    monkeypatch.setattr(
        "access.views.require_channel_membership", lambda _telegram_id: None
    )
    monkeypatch.setattr(clock, "now", lambda: SUBMIT_AT)
    customer = make_customer(104402)
    first_order = make_delivered_order(
        customer, "revision-bot-bug04-104402-first"
    )
    second_order = make_delivered_order(
        customer, "revision-bot-bug04-104402-second"
    )
    first_text = ("متن اصلاحیه " * 400)[: TELEGRAM_MESSAGE_LIMIT - 1] + "ا"
    second_text = ("توضیح بلند " * 400)[: TELEGRAM_MESSAGE_LIMIT - 1] + "ب"
    factory = APIRequestFactory()
    first_submission = post_update(
        factory,
        customer.telegram_id,
        {
            "kind": "callback",
            "text": f"revision:submit:{first_order.reference}",
            "revision_text": first_text,
        },
        "spec10-bug04-bot-first",
    )
    second_submission = post_update(
        factory,
        customer.telegram_id,
        {
            "kind": "callback",
            "text": f"revision:submit:{second_order.reference}",
            "revision_text": second_text,
        },
        "spec10-bug04-bot-second",
    )
    assert first_submission.status_code == 200, first_submission.data
    assert second_submission.status_code == 200, second_submission.data
    first_reference = first_submission.data["reference"]
    history = post_update(
        factory,
        customer.telegram_id,
        {"kind": "callback", "text": "view:order_history"},
        "spec10-bug04-bot-history",
    )
    assert history.status_code == 200, history.data
    complete = post_update(
        factory,
        customer.telegram_id,
        {
            "kind": "callback",
            "text": f"revision:view:{first_reference}",
        },
        "spec10-bug04-bot-complete",
    )
    assert complete.status_code == 200, complete.data
    assert len(complete.data["message"]) > TELEGRAM_MESSAGE_LIMIT

    session = RecordingTelegramSession()
    bot = Bot(token="104400:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", session=session)
    backend = StaticBackend(history.data)

    async def exercise_bot():
        await handle_callback(
            private_callback(
                bot,
                callback_id="spec10-bug04-history",
                sender_id=customer.telegram_id,
                data="view:order_history",
            ),
            backend,
        )
        sent = [call for call in session.calls if isinstance(call, SendMessage)]
        assert sent
        assert all(
            len(message.text) <= TELEGRAM_MESSAGE_LIMIT for message in sent
        )
        assert (
            "".join(message.text for message in sent)
            == history.data["message"]
        )
        session.calls.clear()
        backend.result = complete.data
        await handle_callback(
            private_callback(
                bot,
                callback_id="spec10-bug04-complete-view",
                sender_id=customer.telegram_id,
                data=f"revision:view:{first_reference}",
            ),
            backend,
        )

    asyncio.run(exercise_bot())
    sent = [call for call in session.calls if isinstance(call, SendMessage)]
    assert len(sent) > 1
    assert all(len(message.text) <= TELEGRAM_MESSAGE_LIMIT for message in sent)
    delivered = "".join(message.text for message in sent)
    assert delivered == complete.data["message"]
    assert first_text in delivered
    assert all(message.reply_markup is None for message in sent[:-1])
    assert isinstance(sent[-1].reply_markup, InlineKeyboardMarkup)
    assert [
        button.callback_data
        for row in sent[-1].reply_markup.inline_keyboard
        for button in row
    ] == [f"order:{first_order.reference}"]
