import datetime

import pytest
from aiogram import Bot
from aiogram.client.session.base import BaseSession
from aiogram.methods import AnswerCallbackQuery, SendMessage
from aiogram.types import CallbackQuery, Chat, Message

NOW = datetime.datetime(2026, 12, 29, 9, 30, tzinfo=datetime.UTC)
PRIVATE_CHAT_PROMPT = (
    "برای مشاهده سفارش و پرداخت، لطفاً در چت خصوصی ربات پیام دهید."
)


class RecordingBackend:
    def __init__(self) -> None:
        self.calls: list[tuple[int, str, str]] = []

    async def acknowledge(self, sender_id: int, kind: str, text: str) -> str:
        self.calls.append((sender_id, kind, text))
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


def group_message(bot: Bot, *, sender_id: int, chat_id: int, text: str) -> Message:
    return Message.model_validate(
        {
            "message_id": 10,
            "date": NOW,
            "chat": {"id": chat_id, "type": "supergroup"},
            "from": {"id": sender_id, "is_bot": False, "first_name": "نام شخصی"},
            "text": text,
        },
        context={"bot": bot},
    )


@pytest.mark.asyncio
async def test_group_callback_directs_to_private_chat_without_forwarding_or_exposing_callback_data():
    from bot.backend import Backend
    from bot.handlers import handle_callback

    session = RecordingTelegramSession()
    bot = Bot(token="810000:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", session=session)
    backend: Backend = RecordingBackend()
    sender_id = 810004
    references = (
        "opaque-order-710001",
        "opaque-file-710001",
        "opaque-path-710001/private/secret.file",
    )
    callback_data = f"file:{references[0]}:{references[1]}"
    original = group_message(
        bot,
        sender_id=sender_id,
        chat_id=-100777777,
        text=references[2],
    )
    callback = CallbackQuery.model_validate(
        {
            "id": "callback-710001",
            "from": {"id": sender_id, "is_bot": False, "first_name": "نام شخصی"},
            "chat_instance": "chat-instance-710001",
            "message": original.model_dump(),
            "data": callback_data,
        },
        context={"bot": bot},
    )

    await handle_callback(callback, backend)

    assert backend.calls == []
    telegram_texts = [
        call.text
        for call in session.calls
        if isinstance(call, (SendMessage, AnswerCallbackQuery)) and call.text
    ]
    assert any(PRIVATE_CHAT_PROMPT in text for text in telegram_texts)
    for text in telegram_texts:
        for protected_value in (*references, callback_data, "نام شخصی"):
            assert protected_value not in text
