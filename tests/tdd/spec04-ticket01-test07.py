import datetime
import re

import pytest
from aiogram import Bot
from aiogram.client.session.base import BaseSession
from aiogram.methods import AnswerCallbackQuery, SendMessage
from aiogram.types import CallbackQuery, Chat, InlineKeyboardMarkup, Message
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


def sent_messages(session: RecordingTelegramSession) -> list[SendMessage]:
    return [call for call in session.calls if isinstance(call, SendMessage)]


def inline_buttons(message: SendMessage):
    markup = message.reply_markup
    if not isinstance(markup, InlineKeyboardMarkup):
        return []
    return [button for row in markup.inline_keyboard for button in row]


class RealIntakeBackend:
    async def acknowledge(self, sender_id: int, kind: str, text: str):
        from access.models import Customer

        customer, _ = await sync_to_async(Customer.objects.get_or_create)(
            telegram_id=sender_id,
            defaults={"display_name": "مشتری"},
        )
        if kind == "message":
            if text == "/start":
                return {
                    "view": "menu",
                    "message": "منوی اصلی",
                    "buttons": [
                        {"text": "فروشگاه", "action": "view:shop"},
                    ],
                }
            return await self._answer(customer, text)
        if kind == "callback":
            if text == "view:shop":
                from access.views import view_response

                return (await sync_to_async(view_response)("shop", customer)).data
            if text.startswith("intake:start:"):
                from orders.intake import start_intake

                offering = text.split(":")[2]
                return await sync_to_async(start_intake)(
                    customer, offering, retry_key=f"bot-start-{offering}"
                )
        return {"message": "درخواست شما دریافت شد."}

    async def _answer(self, customer, text: str):
        from orders.intake import answer_active_intake

        return await sync_to_async(answer_active_intake)(
            customer, text, retry_key=f"bot-answer-{text}"
        )


@pytest.mark.asyncio
@pytest.mark.django_db
async def test_persian_conversation_shows_shop_question_and_degree_buttons():
    from bot.handlers import handle_callback, handle_message

    session = RecordingTelegramSession()
    bot = Bot(token="940000:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", session=session)
    backend = RealIntakeBackend()
    sender_id = 940407

    await handle_message(
        private_message(bot, message_id=1, sender_id=sender_id, text="/start"),
        backend,
    )
    menu_buttons = inline_buttons(sent_messages(session)[-1])
    shop_button = next(
        button
        for button in menu_buttons
        if button.callback_data == "view:shop"
    )
    await handle_callback(
        CallbackQuery.model_validate(
            {
                "id": "callback-shop",
                "from": {"id": sender_id, "is_bot": False, "first_name": "مشتری"},
                "chat_instance": "chat-instance-shop",
                "message": private_message(
                    bot, message_id=2, sender_id=sender_id, text="/start"
                ).model_dump(),
                "data": shop_button.callback_data,
            },
            context={"bot": bot},
        ),
        backend,
    )
    shop_reply = sent_messages(session)[-1]
    shop_buttons = inline_buttons(shop_reply)
    assert len(shop_buttons) == 6
    assert all(PERSIAN.search(button.text) for button in shop_buttons)
    actions = {button.callback_data for button in shop_buttons}
    assert "intake:start:thesis_proposal" in actions
    assert "intake:start:paper" in actions

    thesis_button = next(
        button
        for button in shop_buttons
        if button.callback_data == "intake:start:thesis_proposal"
    )
    await handle_callback(
        CallbackQuery.model_validate(
            {
                "id": "callback-start-intake",
                "from": {"id": sender_id, "is_bot": False, "first_name": "مشتری"},
                "chat_instance": "chat-instance-start",
                "message": private_message(
                    bot, message_id=3, sender_id=sender_id, text="فروشگاه"
                ).model_dump(),
                "data": thesis_button.callback_data,
            },
            context={"bot": bot},
        ),
        backend,
    )
    question_reply = sent_messages(session)[-1]
    assert question_reply.text == "نام دانشگاه محل تحصیل خود را وارد کنید"
    assert PERSIAN.search(question_reply.text)
    discard_buttons = [
        button
        for button in inline_buttons(question_reply)
        if button.text == "انصراف از فرم"
    ]
    assert discard_buttons
    assert discard_buttons[0].callback_data.startswith("intake:discard:")

    await handle_message(
        private_message(
            bot,
            message_id=4,
            sender_id=sender_id,
            text="دانشگاه تهران",
        ),
        backend,
    )
    degree_reply = sent_messages(session)[-1]
    assert "مقطع تحصیلی خود را انتخاب کنید" in degree_reply.text
    degree_buttons = inline_buttons(degree_reply)
    labels = [button.text for button in degree_buttons]
    assert labels == [
        "دکتری فوق تخصصی بالینی",
        "دکتری تخصصی بالینی",
        "دکتری حرفه‌ای",
        "PhD",
        "کارشناسی ارشد",
        "انصراف از فرم",
    ]
    assert all(
        len(button.callback_data.encode("utf-8")) <= 64
        for button in degree_buttons
    )


