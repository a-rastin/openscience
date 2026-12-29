import datetime
import os

import pytest
from aiogram import Bot
from aiogram.client.session.base import BaseSession
from aiogram.methods import AnswerCallbackQuery, SendMessage
from aiogram.types import Chat, Message

NOW = datetime.datetime(2026, 12, 29, 9, 30, tzinfo=datetime.UTC)
os.environ.setdefault("SUPPORT_TELEGRAM_CONTACT", "@s01_t02_support")
os.environ.setdefault("SUPPORT_EMAIL", "s01-t02-support@example.test")


class RecordingBackend:
    def __init__(self, access_prompt: str) -> None:
        self.access_prompt = access_prompt
        self.calls: list[tuple[int, str, str]] = []

    async def acknowledge(self, sender_id: int, kind: str, text: str) -> str:
        self.calls.append((sender_id, kind, text))
        return self.access_prompt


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


def telegram_message(
    bot: Bot, *, message_id: int, sender_id: int, chat_id: int, text: str
) -> Message:
    return Message.model_validate(
        {
            "message_id": message_id,
            "date": NOW,
            "chat": {"id": chat_id, "type": "private"},
            "from": {"id": sender_id, "is_bot": False, "first_name": "مشتری"},
            "text": text,
        },
        context={"bot": bot},
    )


@pytest.mark.asyncio
async def test_paysupport_from_access_prompt_gives_configured_contacts_without_order_or_payment_details():
    from bot.backend import Backend
    from bot.handlers import handle_message

    telegram_contact = os.environ["SUPPORT_TELEGRAM_CONTACT"]
    email_contact = os.environ["SUPPORT_EMAIL"]
    access_prompts = {
        "denial": (
            "برای استفاده از ربات ابتدا عضو کانال عمومی شوید. "
            "لینک عضویت: https://t.me/openscience_test_channel"
        ),
        "timeout": "امکان بررسی عضویت کانال وجود ندارد. لطفاً دوباره تلاش کنید.",
    }

    for context, prompt in access_prompts.items():
        session = RecordingTelegramSession()
        bot = Bot(token="810000:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", session=session)
        backend: Backend = RecordingBackend(access_prompt=prompt)
        sender_id = 810003

        start = telegram_message(
            bot,
            message_id=10,
            sender_id=sender_id,
            chat_id=sender_id,
            text="/start",
        )
        await handle_message(start, backend)
        sent_messages = [call for call in session.calls if isinstance(call, SendMessage)]
        assert prompt in sent_messages[-1].text

        support = telegram_message(
            bot,
            message_id=11,
            sender_id=sender_id,
            chat_id=sender_id,
            text="/paysupport",
        )
        await handle_message(support, backend)

        sent_messages = [call for call in session.calls if isinstance(call, SendMessage)]
        support_reply = "\n".join(call.text for call in sent_messages[1:])
        assert telegram_contact in support_reply, context
        assert email_contact in support_reply, context
        for protected_detail in (
            "ORDER-",
            "invoice",
            "charge",
            "Stars",
            "استار",
            "425",
        ):
            assert protected_detail not in support_reply, context
