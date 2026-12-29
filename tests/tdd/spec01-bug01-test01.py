import datetime
import json

import pytest
from aiogram import Bot
from aiogram.client.session.base import BaseSession
from aiogram.methods import AnswerCallbackQuery, SendMessage
from aiogram.types import Chat, Message

NOW = datetime.datetime(2026, 12, 29, 9, 30, tzinfo=datetime.UTC)


class RecordingBackend:
    def __init__(self) -> None:
        self.calls: list[tuple[int, str, str, dict | None]] = []

    async def acknowledge(
        self,
        sender_id: int,
        kind: str,
        text: str,
        evidence: dict | None = None,
    ) -> str:
        self.calls.append((sender_id, kind, text, evidence))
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


@pytest.mark.asyncio
async def test_telegram_successful_payment_forwards_complete_payment_evidence():
    from bot.backend import Backend
    from bot.handlers import handle_message

    session = RecordingTelegramSession()
    bot = Bot(token="810000:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", session=session)
    backend: Backend = RecordingBackend()
    sender_id = 810701
    payment = {
        "currency": "XTR",
        "total_amount": 425,
        "invoice_payload": "deposit-order-810701",
        "telegram_payment_charge_id": "charge-810701",
        "provider_payment_charge_id": "provider-charge-810701",
        "shipping_option_id": "express-810701",
    }
    message = Message.model_validate(
        {
            "message_id": 10,
            "date": NOW,
            "chat": {"id": sender_id, "type": "private"},
            "from": {"id": sender_id, "is_bot": False, "first_name": "مشتری"},
            "successful_payment": payment,
        },
        context={"bot": bot},
    )

    await handle_message(message, backend)

    assert len(backend.calls) == 1
    forwarded_sender_id, forwarded_kind, forwarded_text, forwarded_evidence = (
        backend.calls[0]
    )
    assert forwarded_sender_id == sender_id
    assert forwarded_kind == "successful_payment"
    recorded = forwarded_evidence
    if recorded is None:
        recorded = json.loads(forwarded_text)
    assert recorded == payment

    sent_messages = [call for call in session.calls if isinstance(call, SendMessage)]
    assert [call.text for call in sent_messages] == ["درخواست شما دریافت شد."]
    for protected_value in (
        "deposit-order-810701",
        "charge-810701",
        "provider-charge-810701",
        "425",
    ):
        assert protected_value not in sent_messages[-1].text
