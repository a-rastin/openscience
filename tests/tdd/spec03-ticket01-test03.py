import datetime
import re

import pytest

from aiogram import Bot
from aiogram.client.session.base import BaseSession
from aiogram.methods import AnswerCallbackQuery, SendMessage
from aiogram.types import CallbackQuery, Chat, Message

from catalog.services import prices_view

NOW = datetime.datetime(2026, 12, 30, 9, 30, tzinfo=datetime.UTC)
PERSIAN = re.compile(r"[\u0600-\u06FF]")


class RecordingBackend:
    def __init__(self, payload: dict) -> None:
        self.payload = payload
        self.calls: list[tuple[int, str, str]] = []

    async def acknowledge(self, sender_id: int, kind: str, text: str) -> str | dict:
        self.calls.append((sender_id, kind, text))
        return self.payload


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


@pytest.fixture
def prices_payload(db):
    return prices_view()


@pytest.mark.asyncio
async def test_bot_renders_catalog_persian_prices_for_command_and_menu_button(
    prices_payload,
):
    from bot.handlers import handle_callback, handle_message

    session = RecordingTelegramSession()
    bot = Bot(token="930000:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", session=session)
    backend = RecordingBackend(prices_payload)
    sender_id = 930301

    await handle_message(
        private_message(
            bot, message_id=1, sender_id=sender_id, text="/price"
        ),
        backend,
    )
    sent = [call for call in session.calls if isinstance(call, SendMessage)]
    assert len(sent) == 1
    assert PERSIAN.search(sent[0].text)
    assert "نگارش پایان\u200cنامه" in sent[0].text
    assert "2,500" in sent[0].text
    assert "3,300" in sent[0].text
    assert sent[0].reply_markup is None

    session.calls.clear()
    callback = CallbackQuery.model_validate(
        {
            "id": "callback-prices",
            "from": {"id": sender_id, "is_bot": False, "first_name": "مشتری"},
            "chat_instance": "chat-instance-prices",
            "message": private_message(
                bot, message_id=2, sender_id=sender_id, text="/start"
            ).model_dump(),
            "data": "قیمت\u200cها",
        },
        context={"bot": bot},
    )
    await handle_callback(callback, backend)
    assert backend.calls[-1] == (sender_id, "callback", "view:prices")
    sent = [call for call in session.calls if isinstance(call, SendMessage)]
    assert sent and PERSIAN.search(sent[-1].text)
    assert "2,500" in sent[-1].text
    assert "3,300" in sent[-1].text
