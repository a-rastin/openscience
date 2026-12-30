import datetime
import re

import pytest
from aiogram import Bot
from aiogram.client.session.base import BaseSession
from aiogram.methods import AnswerCallbackQuery, SendMessage
from aiogram.types import CallbackQuery, Chat, Message

NOW = datetime.datetime(2026, 12, 30, 9, 30, tzinfo=datetime.UTC)
PERSIAN = re.compile(r"[\u0600-\u06FF]")
LINK = "https://t.me/test_bot?start=abcdefghijklmnop"
INVITATIONS = {
    "view": "invitations",
    "message": f"لینک دعوت شما:\n{LINK}",
    "link": LINK,
}
STATISTICS = {
    "view": "statistics",
    "message": (
        "آمار دعوت‌های شما:\n"
        "تعداد مشتریان دعوت‌شده: 0\n"
        "پاداش دعوت: 0 استار"
    ),
    "invited_customer_count": 0,
    "rewards": 0,
}


class RecordingBackend:
    def __init__(self) -> None:
        self.calls: list[tuple[int, str, str]] = []

    async def acknowledge(self, sender_id: int, kind: str, text: str) -> dict:
        self.calls.append((sender_id, kind, text))
        if text == "view:invitations":
            return dict(INVITATIONS)
        if text == "view:statistics":
            return dict(STATISTICS)
        return {
            "reason": "order_not_found",
            "action": "return_to_main_menu",
        }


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


def private_callback(bot: Bot, *, sender_id: int, data: str) -> CallbackQuery:
    return CallbackQuery.model_validate(
        {
            "id": f"callback-{sender_id}",
            "from": {
                "id": sender_id,
                "is_bot": False,
                "first_name": "مشتری",
            },
            "chat_instance": f"chat-instance-{sender_id}",
            "message": {
                "message_id": 1,
                "date": NOW,
                "chat": {"id": sender_id, "type": "private"},
                "from": {
                    "id": sender_id,
                    "is_bot": False,
                    "first_name": "مشتری",
                },
                "text": "منوی اصلی",
            },
            "data": data,
        },
        context={"bot": bot},
    )


@pytest.mark.asyncio
async def test_persian_invitation_and_statistics_labels_route_through_the_bot_adapter():
    from bot.handlers import handle_callback

    session = RecordingTelegramSession()
    bot = Bot(token="970000:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", session=session)
    backend = RecordingBackend()
    sender_id = 970201

    routes = [
        ("دعوت‌ها", "view:invitations", LINK),
        ("آمار دعوت", "view:statistics", "استار"),
    ]
    for label, action, expected in routes:
        session.calls.clear()
        backend.calls.clear()
        await handle_callback(
            private_callback(bot, sender_id=sender_id, data=label),
            backend,
        )
        assert backend.calls[-1] == (sender_id, "callback", action)
        sent = [
            call.text
            for call in session.calls
            if isinstance(call, SendMessage)
        ]
        assert len(sent) == 1
        assert PERSIAN.search(sent[0])
        assert expected in sent[0]
