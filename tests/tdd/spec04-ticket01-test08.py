import datetime
import re

import pytest
from aiogram import Bot
from aiogram.client.session.base import BaseSession
from aiogram.methods import AnswerCallbackQuery, SendMessage
from aiogram.types import CallbackQuery, Chat, InlineKeyboardMarkup, Message

NOW = datetime.datetime(2026, 12, 30, 9, 30, tzinfo=datetime.UTC)
PERSIAN = re.compile(r"[\u0600-\u06FF]")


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


class StaleAnswerBackend:
    async def acknowledge(self, sender_id: int, kind: str, text: str):
        return {
            "view": "intake",
            "message": "مقطع تحصیلی خود را انتخاب کنید",
            "reason": "intake_version_conflict",
            "action": "resume_intake",
            "draft": {
                "reference": "draft-ref",
                "offering": "thesis_proposal",
                "step": "degree",
                "version": 2,
                "answers": {"university": "دانشگاه تهران"},
            },
            "question": {
                "step": "degree",
                "kind": "choice",
                "prompt": "مقطع تحصیلی خود را انتخاب کنید",
                "required": True,
                "options": [
                    {"value": "phd", "label": "PhD"},
                    {"value": "masters", "label": "کارشناسی ارشد"},
                ],
            },
            "buttons": [
                {
                    "text": "PhD",
                    "action": "intake:answer:draft-ref:degree:2:phd",
                },
                {
                    "text": "کارشناسی ارشد",
                    "action": "intake:answer:draft-ref:degree:2:masters",
                },
            ],
        }


@pytest.mark.asyncio
async def test_stale_intake_answer_renders_error_and_current_degree_buttons():
    from bot.handlers import handle_message

    session = RecordingTelegramSession()
    bot = Bot(token="940000:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", session=session)
    await handle_message(
        private_message(
            bot,
            message_id=10,
            sender_id=940407,
            text="پاسخ قدیمی",
        ),
        StaleAnswerBackend(),
    )
    reply = sent_messages(session)[-1]
    assert "مقطع تحصیلی خود را انتخاب کنید" in reply.text
    assert "فرم سفارش تغییر کرده است" in reply.text
    buttons = inline_buttons(reply)
    assert [button.text for button in buttons] == ["PhD", "کارشناسی ارشد"]
    assert all(
        button.callback_data.startswith("intake:answer:draft-ref:degree:2:")
        for button in buttons
    )
