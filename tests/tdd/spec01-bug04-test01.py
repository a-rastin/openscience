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
ORDER_REFERENCE = "opaque-order-814001"


class ErrorBackend:
    def __init__(self) -> None:
        self.calls: list[tuple[int, str, str]] = []
        self.result: str | dict = "درخواست شما دریافت شد."

    async def acknowledge(self, sender_id: int, kind: str, text: str) -> str | dict:
        self.calls.append((sender_id, kind, text))
        return self.result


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


def private_callback(
    bot: Bot, *, callback_id: str, sender_id: int, data: str
) -> CallbackQuery:
    return CallbackQuery.model_validate(
        {
            "id": callback_id,
            "from": {"id": sender_id, "is_bot": False, "first_name": "مشتری"},
            "chat_instance": f"chat-instance-{callback_id}",
            "message": private_message(
                bot, message_id=90, sender_id=sender_id, text="/start"
            ).model_dump(),
            "data": data,
        },
        context={"bot": bot},
    )


def inline_buttons(message: SendMessage):
    markup = message.reply_markup
    if not isinstance(markup, InlineKeyboardMarkup):
        return []
    return [button for row in markup.inline_keyboard for button in row]


@pytest.mark.asyncio
async def test_backend_error_responses_render_safe_persian_messages_and_recovery_buttons():
    from bot.backend import Backend
    from bot.handlers import handle_callback, handle_message

    session = RecordingTelegramSession()
    bot = Bot(token="810000:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", session=session)
    backend: Backend = ErrorBackend()
    sender_id = 814001

    cases = [
        (
            {"reason": "order_not_found", "action": "return_to_main_menu"},
            "return_to_main_menu",
        ),
        (
            {"reason": "temporary_failure", "action": "retry_with_same_request"},
            "retry_with_same_request",
        ),
        (
            {"reason": "invalid_title_edit", "action": "open_order_detail"},
            "view:order_history",
        ),
        (
            {
                "reason": "order_version_conflict",
                "action": "open_order_detail",
                "order": {
                    "reference": ORDER_REFERENCE,
                    "title": "عنوان تازه",
                    "version": 2,
                },
            },
            f"order:{ORDER_REFERENCE}",
        ),
        (
            {
                "reason": "title_locked",
                "action": "open_order_detail",
                "order": {
                    "reference": ORDER_REFERENCE,
                    "title": "عنوان قفل‌شده",
                    "version": 1,
                },
            },
            f"order:{ORDER_REFERENCE}",
        ),
        (
            {"reason": "invalid_order_version", "action": "open_order_detail"},
            "view:order_history",
        ),
        (
            {"reason": "invalid_request_body", "action": "submit_valid_json_body"},
            None,
        ),
        (
            {
                "reason": "private_chat_required",
                "action": "continue_in_private_chat",
                "message": "برای مشاهده سفارش و پرداخت، لطفاً در چت خصوصی ربات پیام دهید.",
            },
            None,
        ),
        (
            {"reason": "unexpected_reason", "action": "unknown_action"},
            None,
        ),
        (
            {"reason": "missing_bot_credentials", "action": "provide_bot_credentials"},
            None,
        ),
    ]

    for index, (result, expected_callback) in enumerate(cases):
        backend.result = result
        session.calls.clear()

        await handle_message(
            private_message(
                bot, message_id=100 + index, sender_id=sender_id, text="/subscriptions"
            ),
            backend,
        )

        sent = [call for call in session.calls if isinstance(call, SendMessage)]
        assert sent, result
        rendered = sent[-1]
        assert rendered.text and PERSIAN.search(rendered.text)
        assert str(result["reason"]) not in rendered.text
        assert str(result["action"]) not in rendered.text

        buttons = inline_buttons(rendered)
        if expected_callback is None:
            assert not buttons, result
        else:
            assert buttons, result
            assert all(PERSIAN.search(button.text) for button in buttons)
            assert [button.callback_data for button in buttons] == [
                expected_callback
            ]

    backend.result = {"reason": "order_not_found", "action": "return_to_main_menu"}
    session.calls.clear()
    await handle_callback(
        private_callback(
            bot, callback_id="callback-error-814001", sender_id=sender_id, data="view:order_history"
        ),
        backend,
    )
    sent = [call for call in session.calls if isinstance(call, SendMessage)]
    assert sent, "callback errors must be delivered as a message with controls"
    assert sent[-1].text and PERSIAN.search(sent[-1].text)
    buttons = inline_buttons(sent[-1])
    assert [button.callback_data for button in buttons] == [
        "return_to_main_menu"
    ]
    assert backend.calls[-1] == (sender_id, "callback", "view:order_history")
