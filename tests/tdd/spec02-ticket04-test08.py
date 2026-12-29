import datetime
import re

import pytest
from aiogram import Bot
from aiogram.client.session.base import BaseSession
from aiogram.methods import AnswerCallbackQuery, SendMessage
from aiogram.types import Chat, InlineKeyboardMarkup, Message

NOW = datetime.datetime(2026, 12, 29, 9, 30, tzinfo=datetime.UTC)
PERSIAN = re.compile(r"[\u0600-\u06FF]")
SAFE_TEMPORARY_MESSAGE = "خطای موقت در سرور رخ داد. لطفاً دوباره تلاش کنید."


class LeakingErrorBackend:
    def __init__(self, result: dict) -> None:
        self.result = result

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


def rendered_content(session: RecordingTelegramSession) -> str:
    parts: list[str] = []
    for call in session.calls:
        if isinstance(call, AnswerCallbackQuery) and call.text:
            parts.append(call.text)
        if isinstance(call, SendMessage):
            parts.append(call.text)
            markup = call.reply_markup
            if isinstance(markup, InlineKeyboardMarkup):
                for row in markup.inline_keyboard:
                    for button in row:
                        for value in (
                            button.text,
                            button.url,
                            button.callback_data,
                        ):
                            if value:
                                parts.append(value)
    return "\n".join(parts)


@pytest.mark.asyncio
async def test_injected_exception_secrets_never_appear_in_the_persian_prompt():
    from bot.handlers import handle_message

    token = "bot-token-LEAK-840481"
    payment_secret = "payment-secret-840481"
    private_path = "/srv/private/840481/secret.pdf"
    exception_text = "RuntimeError: injected failure 840481"
    traceback_text = "Traceback (most recent call last): secret frame 840481"
    forbidden = [
        token,
        payment_secret,
        private_path,
        exception_text,
        traceback_text,
        "Traceback",
        "RuntimeError",
    ]

    session = RecordingTelegramSession()
    bot = Bot(token="810000:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", session=session)
    backend = LeakingErrorBackend(
        {
            "reason": "temporary_failure",
            "action": "retry_with_same_request",
            "message": (
                f"token={token} payment_secret={payment_secret} "
                f"path={private_path}\n{exception_text}\n{traceback_text}"
            ),
            "exception": exception_text,
            "traceback": traceback_text,
        }
    )

    await handle_message(
        private_message(bot, sender_id=840481, text="/subscriptions"),
        backend,
    )

    sent = [call for call in session.calls if isinstance(call, SendMessage)]
    assert sent, "temporary failure must still render a safe Persian prompt"
    prompt = sent[-1]
    assert prompt.text == SAFE_TEMPORARY_MESSAGE
    assert PERSIAN.search(prompt.text)
    buttons = [
        button
        for row in prompt.reply_markup.inline_keyboard
        for button in row
    ]
    assert [button.callback_data for button in buttons] == [
        "retry_with_same_request"
    ]
    assert all(PERSIAN.search(button.text) for button in buttons)
    content = rendered_content(session)
    for value in forbidden:
        assert value not in content
