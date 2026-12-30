import datetime
import re

import pytest
from aiogram import Bot
from aiogram.client.session.base import BaseSession
from aiogram.methods import AnswerCallbackQuery, SendMessage
from aiogram.types import (
    CallbackQuery,
    Chat,
    InlineKeyboardMarkup,
    Message,
)

NOW = datetime.datetime(2026, 12, 29, 9, 30, tzinfo=datetime.UTC)
PERSIAN = re.compile(r"[\u0600-\u06FF]")
REFERENCE = "opaque-order-840421"
LATEST_TITLE = "عنوان تازه 840421"


class StaleEditBackend:
    def __init__(self) -> None:
        self.calls: list[tuple[int, str, str]] = []
        self.order = {"title": LATEST_TITLE, "version": 2}

    async def acknowledge(self, sender_id: int, kind: str, text: str) -> str | dict:
        self.calls.append((sender_id, kind, text))
        if text.startswith(f"edit_title:{REFERENCE}:"):
            return {
                "reason": "order_version_conflict",
                "action": "open_order_detail",
                "order": {
                    "reference": REFERENCE,
                    "title": self.order["title"],
                    "version": self.order["version"],
                },
            }
        if text == f"order:{REFERENCE}":
            return {
                "view": "order_detail",
                "message": (
                    "جزئیات سفارش\n"
                    f"عنوان: {self.order['title']}\n"
                    "پژوهشگر: پژوهشگر 840421"
                ),
                "order": {
                    "reference": REFERENCE,
                    "title": self.order["title"],
                    "researcher_name": "پژوهشگر 840421",
                    "version": self.order["version"],
                },
            }
        return "درخواست شما دریافت شد."


class RecordingTelegramSession(BaseSession):
    def __init__(self) -> None:
        super().__init__()
        self.calls: list[SendMessage | AnswerCallbackQuery] = []

    async def close(self) -> None:
        pass

    async def make_request(self, bot, method, timeout=None):
        self.calls.append(method)
        if isinstance(method, SendMessage):
            return Message(
                message_id=1,
                date=NOW,
                chat=Chat(id=method.chat_id, type="private"),
                text=method.text,
            )
        if isinstance(method, AnswerCallbackQuery):
            return True
        raise AssertionError(f"unexpected Telegram method: {method!r}")

    async def stream_content(self, *args, **kwargs):
        yield b""


def private_message(bot: Bot, *, sender_id: int, text: str) -> Message:
    return Message.model_validate(
        {
            "message_id": 10,
            "date": NOW,
            "chat": {"id": sender_id, "type": "private"},
            "from": {"id": sender_id, "is_bot": False, "first_name": "مشتری"},
            "text": text,
        },
        context={"bot": bot},
    )


def private_callback(
    bot: Bot, *, callback_id: str, sender_id: int, data: str
) -> CallbackQuery:
    return CallbackQuery.model_validate(
        {
            "id": callback_id,
            "from": {"id": sender_id, "is_bot": False, "first_name": "مشتری"},
            "chat_instance": f"chat-instance-{callback_id}",
            "message": private_message(
                bot, sender_id=sender_id, text=f"سفارش {REFERENCE}"
            ).model_dump(),
            "data": data,
        },
        context={"bot": bot},
    )


def inline_buttons(message: SendMessage):
    markup = message.reply_markup
    if not isinstance(markup, InlineKeyboardMarkup):
        return []
    return [button for row in markup.inline_keyboard for button in row]


@pytest.mark.asyncio
async def test_stale_edit_prompt_offers_latest_version_and_next_request_reviews_it():
    from bot.handlers import handle_callback

    session = RecordingTelegramSession()
    bot = Bot(token="810000:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", session=session)
    backend = StaleEditBackend()
    sender_id = 840421

    await handle_callback(
        private_callback(
            bot,
            callback_id="callback-stale-840421",
            sender_id=sender_id,
            data=f"edit_title:{REFERENCE}:1",
        ),
        backend,
    )

    assert backend.calls[-1] == (
        sender_id,
        "callback",
        f"edit_title:{REFERENCE}:1",
    )
    assert backend.order == {"title": LATEST_TITLE, "version": 2}
    sent = [call for call in session.calls if isinstance(call, SendMessage)]
    assert sent, "stale edit must prompt the Customer"
    stale_prompt = sent[-1]
    assert stale_prompt.text and PERSIAN.search(stale_prompt.text)
    assert LATEST_TITLE in stale_prompt.text
    assert "۲" in stale_prompt.text
    buttons = inline_buttons(stale_prompt)
    assert [button.callback_data for button in buttons] == [f"order:{REFERENCE}"]
    assert all(PERSIAN.search(button.text) for button in buttons)

    session.calls.clear()
    await handle_callback(
        private_callback(
            bot,
            callback_id="callback-review-840421",
            sender_id=sender_id,
            data=buttons[0].callback_data,
        ),
        backend,
    )

    assert backend.calls[-1] == (
        sender_id,
        "callback",
        f"order:{REFERENCE}",
    )
    reviewed = [call for call in session.calls if isinstance(call, SendMessage)][-1]
    assert reviewed.text and LATEST_TITLE in reviewed.text
