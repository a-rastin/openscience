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
MENU_BUTTONS = [
    {"text": "فروشگاه", "action": "view:shop"},
    {"text": "سفارش\u200cهای من", "action": "view:order_history"},
    {"text": "کیف پول", "action": "view:wallet"},
    {"text": "قیمت\u200cها", "action": "view:prices"},
    {"text": "شرایط استفاده", "action": "view:terms"},
    {"text": "پشتیبانی", "action": "view:support"},
]
VIEW_MESSAGES = {
    "shop": "فروشگاه",
    "order_history": "سفارش\u200cهای من",
    "wallet": "کیف پول",
    "prices": "قیمت\u200cها",
}
COMMAND_VIEWS = {
    "/purchase": "shop",
    "/subscriptions": "order_history",
    "/wallet": "wallet",
    "/price": "prices",
}


class RecordingBackend:
    def __init__(self) -> None:
        self.calls: list[tuple[int, str, str]] = []
        self.destinations: list[str] = []

    async def acknowledge(self, sender_id: int, kind: str, text: str) -> str | dict:
        self.calls.append((sender_id, kind, text))
        if kind == "message" and (text == "/start" or text.startswith("/start ")):
            return {
                "view": "menu",
                "message": "منوی اصلی",
                "buttons": MENU_BUTTONS,
            }
        destination = None
        if kind == "message" and text in COMMAND_VIEWS:
            destination = COMMAND_VIEWS[text]
        if kind == "callback" and text.startswith("view:"):
            referenced = text.split(":", 1)[1]
            if referenced in VIEW_MESSAGES:
                destination = referenced
        if destination is not None:
            self.destinations.append(destination)
            return {
                "view": destination,
                "message": VIEW_MESSAGES[destination],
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


def telegram_texts(session: RecordingTelegramSession) -> list[str]:
    return [
        call.text
        for call in session.calls
        if isinstance(call, (SendMessage, AnswerCallbackQuery)) and call.text
    ]


@pytest.mark.asyncio
async def test_menu_buttons_route_to_same_destinations_as_commands_and_render_plain_strings():
    from bot.backend import Backend
    from bot.handlers import handle_callback, handle_message

    session = RecordingTelegramSession()
    bot = Bot(token="810000:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", session=session)
    backend: Backend = RecordingBackend()
    sender_id = 810101

    start = private_message(
        bot, message_id=10, sender_id=sender_id, text="/start"
    )
    await handle_message(start, backend)

    sent_messages = [call for call in session.calls if isinstance(call, SendMessage)]
    assert len(sent_messages) == 1
    menu_message = sent_messages[0]
    assert PERSIAN.search(menu_message.text)
    assert isinstance(menu_message.reply_markup, InlineKeyboardMarkup)
    menu_buttons = [
        button
        for row in menu_message.reply_markup.inline_keyboard
        for button in row
    ]
    assert all(PERSIAN.search(button.text) for button in menu_buttons)
    assert all(
        button.callback_data.startswith("view:") for button in menu_buttons
    )
    labels_by_action = {
        button.callback_data: button.text for button in menu_buttons
    }
    assert labels_by_action["view:order_history"] == "سفارش\u200cهای من"
    assert labels_by_action["view:shop"] == "فروشگاه"
    assert labels_by_action["view:wallet"] == "کیف پول"
    assert labels_by_action["view:prices"] == "قیمت\u200cها"

    routes = [
        ("/purchase", "shop", "فروشگاه"),
        ("/subscriptions", "order_history", "سفارش\u200cهای من"),
        ("/wallet", "wallet", "کیف پول"),
        ("/price", "prices", "قیمت\u200cها"),
    ]
    for index, (command, destination, label) in enumerate(routes):
        session.calls.clear()
        backend.destinations.clear()

        command_message = private_message(
            bot, message_id=20 + index * 2, sender_id=sender_id, text=command
        )
        await handle_message(command_message, backend)
        assert backend.calls[-1] == (sender_id, "message", command)
        assert backend.destinations == [destination]
        assert any(label in text for text in telegram_texts(session)), command

        session.calls.clear()
        backend.destinations.clear()
        old_menu_message = private_message(
            bot, message_id=21 + index * 2, sender_id=sender_id, text="/start"
        )
        callback = CallbackQuery.model_validate(
            {
                "id": f"callback-menu-{destination}",
                "from": {
                    "id": sender_id,
                    "is_bot": False,
                    "first_name": "مشتری",
                },
                "chat_instance": f"chat-instance-menu-{destination}",
                "message": old_menu_message.model_dump(),
                "data": labels_by_action[f"view:{destination}"],
            },
            context={"bot": bot},
        )
        await handle_callback(callback, backend)
        assert backend.calls[-1] == (
            sender_id,
            "callback",
            f"view:{destination}",
        )
        assert backend.destinations == [destination]
        assert any(label in text for text in telegram_texts(session)), destination

    session.calls.clear()
    plain = private_message(
        bot, message_id=40, sender_id=sender_id, text="پیام آزمایشی"
    )
    await handle_message(plain, backend)
    plain_reply = [
        call.text for call in session.calls if isinstance(call, SendMessage)
    ]
    assert plain_reply == ["درخواست شما دریافت شد."]
