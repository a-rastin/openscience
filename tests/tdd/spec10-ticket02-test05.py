import datetime
import re

import pytest
from aiogram import Bot
from aiogram.client.session.base import BaseSession
from aiogram.methods import (
    AnswerCallbackQuery,
    SendInvoice,
    SendMessage,
)
from aiogram.types import (
    CallbackQuery,
    Chat,
    InlineKeyboardMarkup,
    LabeledPrice,
    Message,
)

NOW = datetime.datetime(2026, 12, 30, 9, 30, tzinfo=datetime.UTC)
PERSIAN = re.compile(r"[\u0600-\u06FF]")
REVISION_REFERENCE = "revision-bot-10205"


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
        if isinstance(method, AnswerCallbackQuery):
            return True
        raise AssertionError(f"unexpected Telegram method: {method!r}")

    async def stream_content(self, *args, **kwargs):
        yield b""


def private_callback(bot: Bot, *, sender_id: int, data: str) -> CallbackQuery:
    return CallbackQuery.model_validate(
        {
            "id": "callback-revision-bot",
            "from": {"id": sender_id, "is_bot": False, "first_name": "مشتری"},
            "chat_instance": "chat-instance-revision-bot",
            "message": {
                "message_id": 1,
                "date": NOW,
                "chat": {"id": sender_id, "type": "private"},
                "from": {"id": sender_id, "is_bot": False, "first_name": "مشتری"},
                "text": "سفارش‌های من",
            },
            "data": data,
        },
        context={"bot": bot},
    )


class RevisionBotBackend:
    def __init__(self) -> None:
        self.calls: list[tuple] = []

    async def acknowledge(
        self, sender_id, kind, text, evidence=None, update_id=None, retry_key=None
    ):
        self.calls.append((sender_id, kind, text))
        if text.startswith("pay:revision_fee:"):
            return {
                "view": "checkout",
                "purpose": "revision_fee",
                "message": (
                    "پرداخت هزینه اصلاحیه\n"
                    "مبلغ هزینه اصلاحیه: 350 استار\n"
                    "اعتبار اعمال‌شده: 0 استار\n"
                    "مبلغ قابل پرداخت با استار تلگرام: 350 استار"
                ),
                "total": 350,
                "revision": {
                    "reference": REVISION_REFERENCE,
                    "order_reference": "order-revision-bot",
                    "fee": 350,
                    "status": "awaiting_fee",
                },
                "funding": {
                    "amount_due": 350,
                    "credit_applied": 0,
                    "external_amount": 350,
                },
                "attempt": {
                    "reference": "attempt-revision-bot",
                    "purpose": "revision_fee",
                    "status": "active",
                    "amount_due": 350,
                    "credit_applied": 0,
                    "external_amount": 350,
                    "currency": "XTR",
                    "revision_reference": REVISION_REFERENCE,
                },
                "invoice": {
                    "title": "هزینه اصلاحیه",
                    "description": "هزینه اصلاحیه سفارش order-revision-bot",
                    "payload": "payload-revision-bot",
                    "currency": "XTR",
                    "amount": 350,
                    "label": "هزینه اصلاحیه",
                },
                "buttons": [
                    {
                        "text": "لغو پرداخت",
                        "action": "pay:cancel:attempt-revision-bot",
                    }
                ],
            }
        if text == "view:order_history":
            return {
                "view": "order_history",
                "message": (
                    "سفارش‌های من\n\n"
                    "عنوان: پایان‌نامه\n"
                    "کد سفارش: order-revision-bot\n"
                    "وضعیت: تحویل‌شده\n"
                    "اصلاحیه: در انتظار تأیید مدیر\n"
                    f"کد اصلاحیه: {REVISION_REFERENCE}"
                ),
                "buttons": [
                    {
                        "text": "مشاهده سفارش",
                        "action": "order:order-revision-bot",
                    }
                ],
            }
        raise AssertionError(f"unexpected callback text: {text}")


def inline_buttons(message: SendMessage):
    markup = message.reply_markup
    if not isinstance(markup, InlineKeyboardMarkup):
        return []
    return [button for row in markup.inline_keyboard for button in row]


@pytest.mark.asyncio
async def test_bot_renders_revision_fee_checkout_invoice_and_history_confirmation():
    from bot.handlers import handle_callback

    session = RecordingTelegramSession()
    bot = Bot(token="102050:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", session=session)
    backend = RevisionBotBackend()
    sender_id = 102050

    result = await handle_callback(
        private_callback(
            bot,
            sender_id=sender_id,
            data=f"pay:revision_fee:{REVISION_REFERENCE}",
        ),
        backend,
    )
    assert result["view"] == "checkout"
    messages = [call for call in session.calls if isinstance(call, SendMessage)]
    invoices = [call for call in session.calls if isinstance(call, SendInvoice)]
    assert len(messages) == 1
    text = messages[0].text
    assert PERSIAN.search(text)
    assert "350" in text
    assert "0" in text
    assert "استار" in text
    assert "اصلاحیه" in text
    assert "اعتبار" in text
    assert "قابل پرداخت" in text
    assert len(invoices) == 1
    invoice = invoices[0]
    assert invoice.currency == "XTR"
    assert invoice.payload == "payload-revision-bot"
    assert invoice.title == "هزینه اصلاحیه"
    assert PERSIAN.search(invoice.description)
    assert invoice.prices == [
        LabeledPrice(label="هزینه اصلاحیه", amount=350)
    ]

    session.calls.clear()
    history = await handle_callback(
        private_callback(
            bot,
            sender_id=sender_id,
            data="view:order_history",
        ),
        backend,
    )
    assert history["view"] == "order_history"
    messages = [call for call in session.calls if isinstance(call, SendMessage)]
    assert len(messages) == 1
    assert "در انتظار تأیید مدیر" in messages[0].text
    assert REVISION_REFERENCE in messages[0].text
    buttons = inline_buttons(messages[0])
    assert [button.callback_data for button in buttons] == [
        "order:order-revision-bot"
    ]
