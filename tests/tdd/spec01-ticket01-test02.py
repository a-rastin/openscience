import datetime

import pytest
from aiogram import Bot
from aiogram.client.session.base import BaseSession
from aiogram.methods import AnswerCallbackQuery, SendMessage
from aiogram.types import CallbackQuery, Chat, Message, User

NOW = datetime.datetime(2026, 12, 29, 9, 30, tzinfo=datetime.UTC)
ACKNOWLEDGEMENT = "درخواست شما دریافت شد."


class RecordingBackend:
    def __init__(self, acknowledgement: str) -> None:
        self.acknowledgement = acknowledgement
        self.calls: list[tuple[int, str, str]] = []

    async def acknowledge(self, sender_id: int, kind: str, text: str) -> str:
        self.calls.append((sender_id, kind, text))
        return self.acknowledgement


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


def telegram_message(bot: Bot, *, message_id: int, sender_id: int, chat_id: int, text: str) -> Message:
    return Message.model_validate(
        {
            "message_id": message_id,
            "date": NOW,
            "chat": {"id": chat_id, "type": "supergroup"},
            "from": {"id": sender_id, "is_bot": False, "first_name": "مشتری"},
            "text": text,
        },
        context={"bot": bot},
    )


@pytest.mark.asyncio
async def test_sender_identity_from_message_and_callback():
    from bot.backend import Backend
    from bot.handlers import handle_callback, handle_message

    session = RecordingTelegramSession()
    bot = Bot(token="810000:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", session=session)
    backend: Backend = RecordingBackend(acknowledgement=ACKNOWLEDGEMENT)

    sender_id = 810001
    group_chat_id = -100999999
    message = telegram_message(
        bot,
        message_id=10,
        sender_id=sender_id,
        chat_id=group_chat_id,
        text="/start",
    )

    await handle_message(message, backend)

    original_message = telegram_message(
        bot,
        message_id=11,
        sender_id=810001,
        chat_id=-100888888,
        text="/start",
    )
    callback_sender_id = 810002
    callback = CallbackQuery.model_validate(
        {
            "id": "callback-1",
            "from": {"id": callback_sender_id, "is_bot": False, "first_name": "مشتری"},
            "chat_instance": "chat-instance-1",
            "message": original_message.model_dump(),
            "data": "start",
        },
        context={"bot": bot},
    )

    await handle_callback(callback, backend)

    assert [call[0] for call in backend.calls] == [sender_id, callback_sender_id]

    sent_messages = [call for call in session.calls if isinstance(call, SendMessage)]
    assert [call.text for call in sent_messages] == [ACKNOWLEDGEMENT]
    callback_answers = [call for call in session.calls if isinstance(call, AnswerCallbackQuery)]
    assert [call.text for call in callback_answers] == [ACKNOWLEDGEMENT]
