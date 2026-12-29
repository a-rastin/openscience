import datetime
import os

import pytest
from aiogram import Bot
from aiogram.client.session.base import BaseSession
from aiogram.methods import (
    AnswerCallbackQuery,
    SendDocument,
    SendInvoice,
    SendMessage,
)
from aiogram.types import Chat, Message

NOW = datetime.datetime(2026, 12, 29, 9, 30, tzinfo=datetime.UTC)
PRIVATE_CHAT_PROMPT = (
    "برای مشاهده سفارش و پرداخت، لطفاً در چت خصوصی ربات پیام دهید."
)
os.environ.setdefault("SUPPORT_TELEGRAM_CONTACT", "@s01_t03_support")
os.environ.setdefault("SUPPORT_EMAIL", "s01-t03-support@example.test")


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


def group_message(
    bot: Bot,
    *,
    sender_id: int,
    chat_id: int,
    display_name: str,
    text: str | None = None,
    payment_payload: str | None = None,
) -> Message:
    payload: dict[str, object] = {
        "message_id": 10,
        "date": NOW,
        "chat": {"id": chat_id, "type": "supergroup"},
        "from": {"id": sender_id, "is_bot": False, "first_name": display_name},
    }
    if text is not None:
        payload["text"] = text
    if payment_payload is not None:
        payload["successful_payment"] = {
            "currency": "XTR",
            "total_amount": 425,
            "invoice_payload": payment_payload,
            "telegram_payment_charge_id": "charge-710002",
            "provider_payment_charge_id": "provider-charge-710002",
        }
    return Message.model_validate(payload, context={"bot": bot})


@pytest.mark.asyncio
async def test_group_payment_attempt_fails_without_queueing_while_paysupport_remains_available():
    from bot.backend import Backend
    from bot.handlers import handle_message

    telegram_contact = os.environ["SUPPORT_TELEGRAM_CONTACT"]
    email_contact = os.environ["SUPPORT_EMAIL"]
    session = RecordingTelegramSession()
    bot = Bot(token="810000:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", session=session)
    backend: Backend = RecordingBackend()
    sender_id = 810005
    group_chat_id = -100777778
    display_name = "نام شخصی 710002"
    invoice_payload = "opaque-order-710002"
    protected_values = (
        invoice_payload,
        "charge-710002",
        "provider-charge-710002",
        display_name,
        "425",
    )

    payment = group_message(
        bot,
        sender_id=sender_id,
        chat_id=group_chat_id,
        display_name=display_name,
        payment_payload=invoice_payload,
    )
    await handle_message(payment, backend)

    assert backend.calls == []
    telegram_texts = [
        call.text
        for call in session.calls
        if isinstance(call, (SendMessage, AnswerCallbackQuery)) and call.text
    ]
    assert any(PRIVATE_CHAT_PROMPT in text for text in telegram_texts)
    for text in telegram_texts:
        for protected_value in protected_values:
            assert protected_value not in text

    support = group_message(
        bot,
        sender_id=sender_id,
        chat_id=group_chat_id,
        display_name=display_name,
        text="/paysupport",
    )
    await handle_message(support, backend)

    assert backend.calls == []
    support_reply = [
        call.text for call in session.calls if isinstance(call, SendMessage)
    ][-1]
    assert telegram_contact in support_reply
    assert email_contact in support_reply
    for protected_value in protected_values:
        assert protected_value not in support_reply
    assert not any(
        isinstance(call, (SendDocument, SendInvoice)) for call in session.calls
    )
