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


class OrderBackend:
    def __init__(self) -> None:
        self.calls: list[tuple[int, str, str]] = []
        self.orders = [
            {
                "owner_id": OWNER_ID,
                "id": OWNED_INTERNAL_ID,
                "reference": OWNED_REFERENCE,
                "title": OWNED_TITLE,
                "researcher_name": OWNED_RESEARCHER,
            },
            {
                "owner_id": OTHER_ID,
                "id": FOREIGN_INTERNAL_ID,
                "reference": FOREIGN_REFERENCE,
                "title": FOREIGN_TITLE,
                "researcher_name": FOREIGN_RESEARCHER,
            },
        ]

    async def acknowledge(self, sender_id: int, kind: str, text: str) -> str | dict:
        self.calls.append((sender_id, kind, text))
        if (kind == "message" and text == "/subscriptions") or (
            kind == "callback" and text == "view:order_history"
        ):
            owned = [
                order for order in self.orders if order["owner_id"] == sender_id
            ]
            if not owned:
                return {
                    "view": "order_history",
                    "message": "سفارش\u200cهای من\nشما هنوز سفارشی ثبت نکرده\u200cاید.",
                }
            lines = ["سفارش\u200cهای من"]
            for order in owned:
                lines.append(
                    f"عنوان: {order['title']}\nکد سفارش: {order['reference']}"
                )
            return {
                "view": "order_history",
                "message": "\n\n".join(lines),
                "orders": [
                    {
                        "id": order["id"],
                        "reference": order["reference"],
                        "title": order["title"],
                    }
                    for order in owned
                ],
            }
        for order in self.orders:
            if order["reference"] in text:
                if order["owner_id"] != sender_id:
                    return {
                        "reason": "order_not_found",
                        "action": "return_to_main_menu",
                        "message": "سفارش مورد نظر یافت نشد.",
                    }
                return {
                    "view": "order_detail",
                    "order": {
                        "id": order["id"],
                        "reference": order["reference"],
                        "title": order["title"],
                        "researcher_name": order["researcher_name"],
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


def private_message(
    bot: Bot, *, message_id: int, sender_id: int, text: str
) -> Message:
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


def private_callback(
    bot: Bot, *, callback_id: str, sender_id: int, data: str
) -> CallbackQuery:
    return CallbackQuery.model_validate(
        {
            "id": callback_id,
            "from": {"id": sender_id, "is_bot": False, "first_name": "مشتری"},
            "chat_instance": f"chat-instance-{callback_id}",
            "message": private_message(
                bot, message_id=80, sender_id=sender_id, text="/subscriptions"
            ).model_dump(),
            "data": data,
        },
        context={"bot": bot},
    )


def sent_messages(session: RecordingTelegramSession) -> list[SendMessage]:
    return [call for call in session.calls if isinstance(call, SendMessage)]


def inline_buttons(message: SendMessage):
    markup = message.reply_markup
    if not isinstance(markup, InlineKeyboardMarkup):
        return []
    return [button for row in markup.inline_keyboard for button in row]


def rendered_content(session: RecordingTelegramSession) -> str:
    parts: list[str] = []
    for call in session.calls:
        if isinstance(call, AnswerCallbackQuery) and call.text:
            parts.append(call.text)
        if isinstance(call, SendMessage):
            parts.append(call.text)
            for button in inline_buttons(call):
                parts.extend(
                    value
                    for value in (button.text, button.url, button.callback_data)
                    if value
                )
    return "\n".join(parts)


OWNER_ID = 810501
OTHER_ID = 810502
OWNED_INTERNAL_ID = 424242
FOREIGN_INTERNAL_ID = 434343
OWNED_REFERENCE = "opaque-order-owner-a7f3c9"
FOREIGN_REFERENCE = "opaque-order-foreign-b8e4d0"
OWNED_TITLE = "عنوان سفارش صاحب"
FOREIGN_TITLE = "عنوان سفارش دیگری"
OWNED_RESEARCHER = "پژوهشگر سفارش صاحب"
FOREIGN_RESEARCHER = "پژوهشگر سفارش دیگری"


@pytest.mark.asyncio
async def test_order_history_lists_opaque_controls_and_forwarded_order_reference_reveals_nothing():
    from bot.backend import Backend
    from bot.handlers import handle_callback, handle_message

    session = RecordingTelegramSession()
    bot = Bot(token="810000:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", session=session)
    backend: Backend = OrderBackend()

    await handle_message(
        private_message(
            bot, message_id=70, sender_id=OWNER_ID, text="/subscriptions"
        ),
        backend,
    )
    assert backend.calls[-1] == (OWNER_ID, "message", "/subscriptions")

    listing = sent_messages(session)[-1]
    assert listing.text and PERSIAN.search(listing.text)
    listing_content = rendered_content(session)
    assert str(OWNED_INTERNAL_ID) not in listing_content
    assert str(OWNER_ID) not in listing_content
    assert str(OTHER_ID) not in listing_content
    assert FOREIGN_REFERENCE not in listing_content
    assert FOREIGN_TITLE not in listing_content
    assert FOREIGN_RESEARCHER not in listing_content

    buttons = inline_buttons(listing)
    assert buttons, "Order history listing must render opaque Order controls"
    order_button = next(
        (button for button in buttons if OWNED_REFERENCE in (button.callback_data or "")),
        None,
    )
    assert order_button is not None, "listed Order control must carry its opaque reference"
    assert PERSIAN.search(order_button.text)
    assert order_button.callback_data is not None
    callback_data = order_button.callback_data
    assert str(OWNED_INTERNAL_ID) not in callback_data
    assert FOREIGN_REFERENCE not in callback_data

    session.calls.clear()
    await handle_callback(
        private_callback(
            bot,
            callback_id="callback-owner-order",
            sender_id=OWNER_ID,
            data=callback_data,
        ),
        backend,
    )
    assert backend.calls[-1] == (OWNER_ID, "callback", callback_data)
    detail = sent_messages(session)[-1]
    assert detail.text and PERSIAN.search(detail.text)
    assert OWNED_TITLE in detail.text
    assert OWNED_RESEARCHER in detail.text
    detail_content = rendered_content(session)
    assert str(OWNED_INTERNAL_ID) not in detail_content
    assert str(OWNER_ID) not in detail_content
    assert FOREIGN_REFERENCE not in detail_content
    assert FOREIGN_TITLE not in detail_content
    assert FOREIGN_RESEARCHER not in detail_content

    session.calls.clear()
    await handle_callback(
        private_callback(
            bot,
            callback_id="callback-forwarded-order",
            sender_id=OTHER_ID,
            data=callback_data,
        ),
        backend,
    )
    assert backend.calls[-1] == (OTHER_ID, "callback", callback_data)
    replies = sent_messages(session)
    assert replies, "forwarded Order reference must receive a safe reply"
    error_reply = replies[-1]
    assert error_reply.text and PERSIAN.search(error_reply.text)
    error_content = rendered_content(session)
    assert OWNED_REFERENCE not in error_content
    assert OWNED_TITLE not in error_content
    assert OWNED_RESEARCHER not in error_content
    assert str(OWNED_INTERNAL_ID) not in error_content
    assert str(OWNER_ID) not in error_content
    assert FOREIGN_REFERENCE not in error_content
    assert FOREIGN_TITLE not in error_content
    assert FOREIGN_RESEARCHER not in error_content
    assert str(FOREIGN_INTERNAL_ID) not in error_content
