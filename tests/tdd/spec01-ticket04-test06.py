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
JOIN_URL = "https://t.me/openscience_test_channel"
PRIVATE_CHANNEL_URLS = (
    "https://t.me/+PrivateDocsChannel",
    "https://t.me/private_docs_channel",
)
MENU_BUTTONS = [
    {"text": "فروشگاه", "action": "view:shop"},
    {"text": "سفارش\u200cهای من", "action": "view:order_history"},
    {"text": "کیف پول", "action": "view:wallet"},
    {"text": "قیمت\u200cها", "action": "view:prices"},
    {"text": "دعوت\u200cها", "action": "view:invitations"},
    {"text": "آمار دعوت", "action": "view:statistics"},
    {"text": "شرایط استفاده", "action": "view:terms"},
    {"text": "پشتیبانی", "action": "view:support"},
]
NAVIGATION_ACTIONS = {button["action"] for button in MENU_BUTTONS}
SUPPORT_MESSAGE = (
    "پشتیبانی تلگرام: @s01_t04_support\n"
    "ایمیل پشتیبانی: s01-t04-support@example.test"
)
DENIAL = {
    "reason": "channel_membership_required",
    "action": "join_channel_and_check",
    "message": "برای استفاده از ربات ابتدا عضو کانال عمومی شوید.",
    "join_url": JOIN_URL,
    "support_command": "/paysupport",
    "button": {
        "text": "بررسی عضویت",
        "action": "check_membership",
    },
}


class RecordingBackend:
    def __init__(self) -> None:
        self.calls: list[tuple[int, str, str]] = []

    async def acknowledge(self, sender_id: int, kind: str, text: str) -> str | dict:
        self.calls.append((sender_id, kind, text))
        if kind == "message" and (text == "/start" or text.startswith("/start ")):
            return {
                "view": "menu",
                "message": "منوی اصلی",
                "buttons": MENU_BUTTONS,
            }
        if kind == "message" and text == "/support":
            return {"view": "support", "message": SUPPORT_MESSAGE}
        if kind == "callback" and text == "view:support":
            return {"view": "support", "message": SUPPORT_MESSAGE}
        return dict(DENIAL)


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


@pytest.mark.asyncio
async def test_denied_access_renders_safe_membership_controls_and_menus_avoid_support_chat_or_private_channel():
    from bot.backend import Backend
    from bot.handlers import handle_callback, handle_message

    session = RecordingTelegramSession()
    bot = Bot(token="810000:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", session=session)
    backend: Backend = RecordingBackend()
    sender_id = 810106
    display_name = "مشتری 810106"

    denial_paths = [
        ("message", "/purchase", ("view:", "order_history", "/purchase")),
        (
            "callback",
            "view:order_history",
            ("view:", "order_history", "سفارش\u200cهای من"),
        ),
    ]
    for index, (kind, text, protected_values) in enumerate(denial_paths):
        session.calls.clear()
        message = private_message(
            bot, message_id=50 + index * 2, sender_id=sender_id, text="/start"
        )
        if kind == "message":
            await handle_message(
                private_message(
                    bot, message_id=50 + index * 2, sender_id=sender_id, text=text
                ),
                backend,
            )
        else:
            callback = CallbackQuery.model_validate(
                {
                    "id": f"callback-denied-{index}",
                    "from": {
                        "id": sender_id,
                        "is_bot": False,
                        "first_name": display_name,
                    },
                    "chat_instance": f"chat-instance-denied-{index}",
                    "message": message.model_dump(),
                    "data": text,
                },
                context={"bot": bot},
            )
            await handle_callback(callback, backend)

        assert backend.calls[-1] == (sender_id, kind, text)
        replies = sent_messages(session)
        assert replies, text
        rendered = replies[-1]
        assert rendered.text and DENIAL["message"] in rendered.text
        assert PERSIAN.search(rendered.text)

        buttons = inline_buttons(rendered)
        join_buttons = [button for button in buttons if button.url == JOIN_URL]
        assert join_buttons, "denial must offer the configured join link"
        assert PERSIAN.search(join_buttons[0].text)

        check_buttons = [
            button for button in buttons if button.callback_data == "check_membership"
        ]
        assert check_buttons, "denial must offer a fresh membership check button"
        assert check_buttons[0].text == DENIAL["button"]["text"]

        offers_paysupport = "/paysupport" in rendered.text or any(
            value and "/paysupport" in value
            for button in buttons
            for value in (button.text, button.callback_data)
        )
        assert offers_paysupport, "denial must offer /paysupport"

        serialized = rendered_content(session)
        for protected in (str(sender_id), display_name, *protected_values):
            assert protected not in serialized, protected

        assert PRIVATE_CHANNEL_URLS[0] not in serialized
        assert PRIVATE_CHANNEL_URLS[1] not in serialized
        for button in buttons:
            if button.url:
                assert button.url == JOIN_URL

    session.calls.clear()
    await handle_message(
        private_message(bot, message_id=60, sender_id=sender_id, text="/start"),
        backend,
    )
    menu_reply = sent_messages(session)[-1]
    menu_buttons = inline_buttons(menu_reply)
    assert len(menu_buttons) == len(MENU_BUTTONS)
    assert {button.callback_data for button in menu_buttons} == NAVIGATION_ACTIONS
    assert all(PERSIAN.search(button.text) for button in menu_buttons)
    menu_content = rendered_content(session)

    session.calls.clear()
    callback = CallbackQuery.model_validate(
        {
            "id": "callback-support-view",
            "from": {
                "id": sender_id,
                "is_bot": False,
                "first_name": display_name,
            },
            "chat_instance": "chat-instance-support-view",
            "message": private_message(
                bot, message_id=61, sender_id=sender_id, text="/start"
            ).model_dump(),
            "data": "view:support",
        },
        context={"bot": bot},
    )
    await handle_callback(callback, backend)
    assert backend.calls[-1] == (sender_id, "callback", "view:support")
    support_reply = sent_messages(session)[-1]
    support_content = rendered_content(session)
    assert "@s01_t04_support" in support_content
    assert "s01-t04-support@example.test" in support_content

    for label, reply, content in (
        ("menu", menu_reply, menu_content),
        ("support", support_reply, support_content),
    ):
        lowered = content.lower()
        for conversation_term in (
            "support_chat",
            "supportchat",
            "conversation",
            "گفتگو",
            "مکالمه",
            "چت",
        ):
            assert conversation_term not in lowered, (label, conversation_term)
        for private_url in PRIVATE_CHANNEL_URLS:
            assert private_url not in content, (label, private_url)
        for button in inline_buttons(reply):
            if button.callback_data is not None:
                assert button.callback_data in NAVIGATION_ACTIONS, label
            if button.url is not None:
                assert button.url not in PRIVATE_CHANNEL_URLS, label
