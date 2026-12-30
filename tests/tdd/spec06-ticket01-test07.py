import asyncio
import datetime
import re

import pytest
from aiogram import Bot
from aiogram.client.session.base import BaseSession
from aiogram.methods import (
    AnswerCallbackQuery,
    AnswerPreCheckoutQuery,
    SendInvoice,
    SendMessage,
)
from aiogram.types import (
    CallbackQuery,
    Chat,
    LabeledPrice,
    Message,
    PreCheckoutQuery,
)

NOW = datetime.datetime(2026, 12, 30, 9, 30, tzinfo=datetime.UTC)
PERSIAN = re.compile(r"[\u0600-\u06FF]")


class RecordingTelegramSession(BaseSession):
    def __init__(self) -> None:
        super().__init__()
        self.calls: list = []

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
        if isinstance(method, SendInvoice):
            return Message(
                message_id=2,
                date=NOW,
                chat=Chat(id=method.chat_id, type="private"),
                text=method.title,
            )
        if isinstance(method, (AnswerCallbackQuery, AnswerPreCheckoutQuery)):
            return True
        raise AssertionError(f"unexpected Telegram method: {method!r}")

    async def stream_content(self, *args, **kwargs):
        yield b""


def private_callback(bot: Bot, *, sender_id: int, data: str) -> CallbackQuery:
    return CallbackQuery.model_validate(
        {
            "id": "callback-checkout",
            "from": {"id": sender_id, "is_bot": False, "first_name": "مشتری"},
            "chat_instance": "chat-instance-checkout",
            "message": {
                "message_id": 1,
                "date": NOW,
                "chat": {"id": sender_id, "type": "private"},
                "from": {"id": sender_id, "is_bot": False, "first_name": "مشتری"},
                "text": "قیمت قطعی",
            },
            "data": data,
        },
        context={"bot": bot},
    )


def pre_checkout_query(
    bot: Bot, *, sender_id: int, query_id: str = "precheckout-1"
) -> PreCheckoutQuery:
    return PreCheckoutQuery.model_validate(
        {
            "id": query_id,
            "from": {"id": sender_id, "is_bot": False, "first_name": "مشتری"},
            "currency": "XTR",
            "total_amount": 325,
            "invoice_payload": "payload-325",
        },
        context={"bot": bot},
    )


class CheckoutBackend:
    def __init__(self, decision=None, *, stall=False) -> None:
        self.decision = decision or {"ok": True}
        self.stall = stall
        self.calls: list[tuple] = []
        self.release = asyncio.Event()
        self.started = asyncio.Event()

    async def acknowledge(
        self,
        sender_id,
        kind,
        text,
        evidence=None,
        update_id=None,
        retry_key=None,
    ):
        self.calls.append((sender_id, kind, text, evidence, update_id))
        if self.stall:
            self.started.set()
            await self.release.wait()
            return {"ok": True}
        if kind == "pre_checkout_query":
            return self.decision
        return {
            "view": "checkout",
            "message": (
                "پرداخت پیش‌پرداخت\n"
                "مبلغ قطعی سفارش: 850 استار\n"
                "مدت تحویل: 3 روز\n"
                "مبلغ این قسط: 425 استار\n"
                "اعتبار اعمال‌شده: 100 استار\n"
                "مبلغ قابل پرداخت با استار تلگرام: 325 استار"
            ),
            "funding": {
                "amount_due": 425,
                "credit_applied": 100,
                "external_amount": 325,
            },
            "invoice": {
                "title": "پیش‌پرداخت سفارش",
                "description": "پیش‌پرداخت سفارش opaque-order",
                "payload": "payload-325",
                "currency": "XTR",
                "amount": 325,
                "label": "پیش‌پرداخت",
            },
        }


@pytest.mark.asyncio
async def test_bot_adapter_sends_checkout_summary_and_xtr_invoice():
    from bot.handlers import handle_callback

    session = RecordingTelegramSession()
    bot = Bot(token="960000:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", session=session)
    backend = CheckoutBackend()

    result = await handle_callback(
        private_callback(bot, sender_id=960701, data="pay:deposit:opaque-order"),
        backend,
    )
    assert result["view"] == "checkout"
    messages = [call for call in session.calls if isinstance(call, SendMessage)]
    invoices = [call for call in session.calls if isinstance(call, SendInvoice)]
    assert len(messages) == 1
    assert PERSIAN.search(messages[0].text)
    assert "325" in messages[0].text
    assert len(invoices) == 1
    invoice = invoices[0]
    assert invoice.currency == "XTR"
    assert invoice.payload == "payload-325"
    assert invoice.title == "پیش‌پرداخت سفارش"
    assert PERSIAN.search(invoice.description)
    assert invoice.prices == [LabeledPrice(label="پیش‌پرداخت", amount=325)]


@pytest.mark.asyncio
async def test_bot_adapter_answers_precheckout_and_rejects_slow_validation(
    monkeypatch,
):
    from bot import handlers
    from bot.handlers import handle_pre_checkout_query

    session = RecordingTelegramSession()
    bot = Bot(token="960000:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", session=session)
    approved = CheckoutBackend({"ok": True})
    await handle_pre_checkout_query(
        pre_checkout_query(bot, sender_id=960702), approved, update_id=96071
    )
    assert approved.calls[0][0] == 960702
    assert approved.calls[0][1] == "pre_checkout_query"
    assert approved.calls[0][3]["currency"] == "XTR"
    assert approved.calls[0][3]["total_amount"] == 325
    assert approved.calls[0][3]["invoice_payload"] == "payload-325"
    answers = [
        call
        for call in session.calls
        if isinstance(call, AnswerPreCheckoutQuery)
    ]
    assert answers[-1].ok is True
    assert answers[-1].error_message is None

    rejected = CheckoutBackend({"ok": False, "reason": "invalid_payload"})
    await handle_pre_checkout_query(
        pre_checkout_query(bot, sender_id=960702, query_id="precheckout-2"),
        rejected,
        update_id=96072,
    )
    answers = [
        call
        for call in session.calls
        if isinstance(call, AnswerPreCheckoutQuery)
    ]
    assert answers[-1].pre_checkout_query_id == "precheckout-2"
    assert answers[-1].ok is False
    assert answers[-1].error_message

    monkeypatch.setattr(handlers, "PRE_CHECKOUT_TIMEOUT", 0.05)
    slow = CheckoutBackend(stall=True)
    started = asyncio.get_running_loop().time()
    await asyncio.wait_for(
        handle_pre_checkout_query(
            pre_checkout_query(
                bot, sender_id=960703, query_id="precheckout-slow"
            ),
            slow,
            update_id=96073,
        ),
        timeout=1.0,
    )
    elapsed = asyncio.get_running_loop().time() - started
    assert elapsed < 1.0
    answers = [
        call
        for call in session.calls
        if isinstance(call, AnswerPreCheckoutQuery)
    ]
    assert answers[-1].pre_checkout_query_id == "precheckout-slow"
    assert answers[-1].ok is False
    assert answers[-1].error_message
    slow.release.set()
