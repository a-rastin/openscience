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
from asgiref.sync import sync_to_async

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


def private_callback(bot: Bot, *, sender_id: int, data: str) -> CallbackQuery:
    return CallbackQuery.model_validate(
        {
            "id": f"callback-{data[:20]}",
            "from": {"id": sender_id, "is_bot": False, "first_name": "مشتری"},
            "chat_instance": "chat-instance-ticket09",
            "message": private_message(
                bot, message_id=1, sender_id=sender_id, text="فروشگاه"
            ).model_dump(),
            "data": data,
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


class RealPricingBackend:
    def __init__(self) -> None:
        self.counter = 0

    def _retry_key(self) -> str:
        self.counter += 1
        return f"pricing-bot-{self.counter}"

    async def acknowledge(
        self, sender_id: int, kind: str, text: str, evidence: dict | None = None
    ):
        from access.models import Customer
        from orders.intake import answer_active_intake, answer_intake, start_intake
        from quotes.services import select_price_offer

        customer, _ = await sync_to_async(Customer.objects.get_or_create)(
            telegram_id=sender_id,
            defaults={"display_name": "مشتری"},
        )
        if kind == "message":
            if text == "/start":
                return {
                    "view": "menu",
                    "message": "منوی اصلی",
                    "buttons": [{"text": "فروشگاه", "action": "view:shop"}],
                }
            return await sync_to_async(answer_active_intake)(
                customer,
                text,
                retry_key=self._retry_key(),
            )
        if kind == "callback":
            if text.startswith("intake:start:"):
                offering = text.split(":")[2]
                return await sync_to_async(start_intake)(
                    customer, offering, retry_key=self._retry_key()
                )
            if text.startswith("intake:answer:"):
                parts = text.split(":")
                reference, step, version = parts[2], parts[3], int(parts[4])
                value = ":".join(parts[5:]) if len(parts) > 5 else None
                return await sync_to_async(answer_intake)(
                    customer,
                    reference,
                    step,
                    version,
                    value,
                    retry_key=self._retry_key(),
                )
            if text.startswith("select:"):
                parts = text.split(":")
                return await sync_to_async(select_price_offer)(
                    customer,
                    parts[1],
                    parts[2],
                    retry_key=self._retry_key(),
                )
        return {"message": "درخواست شما دریافت شد."}


@pytest.mark.asyncio
@pytest.mark.django_db
async def test_persian_completed_conversation_shows_price_offer_and_selects_rush():
    from bot.handlers import handle_callback, handle_message
    from quotes.models import Quote

    session = RecordingTelegramSession()
    bot = Bot(token="940000:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", session=session)
    backend = RealPricingBackend()
    sender_id = 940960

    async def send_text(text: str):
        await handle_message(
            private_message(bot, message_id=1, sender_id=sender_id, text=text),
            backend,
        )
        return sent_messages(session)[-1]

    async def click(data: str):
        await handle_callback(
            private_callback(bot, sender_id=sender_id, data=data),
            backend,
        )
        return sent_messages(session)[-1]

    await send_text("/start")
    started = await click("intake:start:research_proposal")
    assert started.text == "نام دانشگاه محل انجام مطالعه را وارد کنید"

    await send_text("دانشگاه تهران")
    await send_text("عنوان طرح تحقیقاتی")
    await send_text("مروری")
    await send_text("دکتر سارا کریمی")
    await send_text("دکتر مریم احمدی")
    instructions = await send_text("توضیحات لازم درباره طرح")
    assert instructions.text == "کد تخفیف خود را وارد کنید"
    skip_button = next(
        button
        for button in inline_buttons(instructions)
        if button.text == "رد کردن"
    )
    completed = await click(skip_button.callback_data)
    assert "فرم سفارش تکمیل شد." in completed.text
    assert PERSIAN.search(completed.text)
    assert "800" in completed.text
    assert "950" in completed.text
    assert "7 روز" in completed.text
    assert "3 روز" in completed.text
    buttons = inline_buttons(completed)
    assert [button.text for button in buttons] == [
        "انتخاب عادی",
        "انتخاب فوری",
    ]
    assert all(
        len(button.callback_data.encode("utf-8")) <= 64 for button in buttons
    )
    rush_button = next(button for button in buttons if button.text == "انتخاب فوری")

    selected = await click(rush_button.callback_data)
    assert "قیمت قطعی سفارش ثبت شد." in selected.text
    assert "فوری" in selected.text
    assert "950" in selected.text
    assert "475" in selected.text
    assert PERSIAN.search(selected.text)

    quote = await sync_to_async(Quote.objects.get)()
    assert quote.option == "rush"
    assert quote.total == 950
    assert quote.duration == 3
