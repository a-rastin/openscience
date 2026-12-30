import datetime
import re

import pytest
from aiogram import Bot
from aiogram.client.session.base import BaseSession
from aiogram.methods import AnswerCallbackQuery, SendMessage
from aiogram.types import CallbackQuery, Chat, InlineKeyboardMarkup, Message

NOW = datetime.datetime(2026, 12, 30, 9, 30, tzinfo=datetime.UTC)
PERSIAN = re.compile(r"[\u0600-\u06FF]")


class RecordingBackend:
    def __init__(self, payload: dict) -> None:
        self.payload = payload
        self.calls: list[tuple[int, str, str]] = []

    async def acknowledge(self, sender_id: int, kind: str, text: str) -> str | dict:
        self.calls.append((sender_id, kind, text))
        return self.payload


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


@pytest.fixture
def price_offer_payload(db):
    from access.models import Customer
    from catalog.models import Degree
    from orders.models import Order
    from quotes.services import present_price_offer

    customer = Customer.objects.create(
        telegram_id=930531, display_name="مشتری 930531"
    )
    order = Order.objects.create(
        customer=customer,
        reference="opaque-order-930531",
        title="پروپوزال پایان‌نامه",
        offering="thesis_proposal",
        degree=Degree.objects.get(key="masters"),
        intake_completed=True,
    )
    return present_price_offer(customer, order.reference)


@pytest.mark.asyncio
async def test_bot_renders_persian_price_offer_buttons_for_offer_and_choices(
    price_offer_payload,
):
    from bot.handlers import handle_callback

    session = RecordingTelegramSession()
    bot = Bot(token="930000:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", session=session)
    backend = RecordingBackend(price_offer_payload)
    sender_id = 930531
    reference = price_offer_payload["price_offer"]["reference"]

    callback = CallbackQuery.model_validate(
        {
            "id": "callback-price-offer",
            "from": {"id": sender_id, "is_bot": False, "first_name": "مشتری"},
            "chat_instance": "chat-instance-price-offer",
            "message": private_message(
                bot, message_id=2, sender_id=sender_id, text="/start"
            ).model_dump(),
            "data": "price_offer:opaque-order-930531",
        },
        context={"bot": bot},
    )
    await handle_callback(callback, backend)

    assert backend.calls[-1] == (
        sender_id,
        "callback",
        "price_offer:opaque-order-930531",
    )
    sent = [call for call in session.calls if isinstance(call, SendMessage)]
    assert len(sent) == 1
    message = sent[0]
    assert PERSIAN.search(message.text)
    assert "700" in message.text
    assert "850" in message.text
    assert isinstance(message.reply_markup, InlineKeyboardMarkup)
    buttons = [
        button
        for row in message.reply_markup.inline_keyboard
        for button in row
    ]
    assert len(buttons) == 2
    assert [button.text for button in buttons] == ["انتخاب عادی", "انتخاب فوری"]
    assert all(PERSIAN.search(button.text) for button in buttons)
    assert [button.callback_data for button in buttons] == [
        f"select:{reference}:standard",
        f"select:{reference}:rush",
    ]
    assert all(
        len(button.callback_data.encode("utf-8")) <= 64 for button in buttons
    )
