import datetime
import re

import pytest
from aiogram import Bot
from aiogram.client.session.base import BaseSession
from aiogram.methods import AnswerCallbackQuery, SendMessage
from aiogram.types import Chat, InlineKeyboardMarkup, Message

NOW = datetime.datetime(2026, 12, 29, 9, 30, tzinfo=datetime.UTC)
PERSIAN = re.compile(r"[\u0600-\u06FF]")


class ErrorBackend:
    def __init__(self) -> None:
        self.result: dict = {}

    async def acknowledge(self, sender_id: int, kind: str, text: str) -> dict:
        return dict(self.result)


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


def inline_buttons(message: SendMessage):
    markup = message.reply_markup
    if not isinstance(markup, InlineKeyboardMarkup):
        return []
    return [button for row in markup.inline_keyboard for button in row]


@pytest.mark.asyncio
async def test_each_private_http_failure_renders_its_stable_safe_persian_prompt():
    from bot.handlers import handle_message

    cases = [
        (
            {"reason": "invalid_update_id", "action": "provide_numeric_update_id"},
            "شناسه به‌روزرسانی تلگرام معتبر نیست.",
            None,
        ),
        (
            {"reason": "missing_retry_key", "action": "provide_retry_key"},
            "کلید تکرار درخواست ارسال نشده است.",
            None,
        ),
        (
            {"reason": "invalid_retry_key", "action": "provide_retry_key"},
            "کلید تکرار درخواست معتبر نیست.",
            None,
        ),
        (
            {"reason": "missing_sender_identity", "action": "provide_telegram_sender_id"},
            "شناسه فرستنده تلگرام مشخص نیست.",
            None,
        ),
        (
            {
                "reason": "invalid_sender_identity",
                "action": "provide_numeric_telegram_sender_id",
            },
            "شناسه فرستنده تلگرام معتبر نیست.",
            None,
        ),
        (
            {
                "reason": "missing_bot_credentials",
                "action": "provide_bot_credentials",
            },
            "احراز هویت ربات انجام نشده است.",
            None,
        ),
        (
            {
                "reason": "invalid_bot_credentials",
                "action": "provide_valid_bot_credentials",
            },
            "احراز هویت ربات معتبر نیست.",
            None,
        ),
        (
            {"reason": "retry_key_conflict", "action": "use_new_retry_key"},
            "این درخواست قبلاً با محتوای متفاوت ثبت شده است. لطفاً از منوی اصلی درخواست جدیدی ارسال کنید.",
            "return_to_main_menu",
        ),
    ]

    for index, (result, expected_message, expected_callback) in enumerate(cases):
        session = RecordingTelegramSession()
        bot = Bot(token="810000:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", session=session)
        backend = ErrorBackend()
        backend.result = result

        await handle_message(
            private_message(
                bot,
                sender_id=840471 + index,
                text="/subscriptions",
            ),
            backend,
        )

        sent = [call for call in session.calls if isinstance(call, SendMessage)]
        assert sent, result
        rendered = sent[-1]
        assert rendered.text == expected_message
        assert PERSIAN.search(rendered.text)
        assert result["reason"] not in rendered.text
        assert result["action"] not in rendered.text
        buttons = inline_buttons(rendered)
        if expected_callback is None:
            assert buttons == [], result
        else:
            assert [button.callback_data for button in buttons] == [
                expected_callback
            ]
            assert all(PERSIAN.search(button.text) for button in buttons)
