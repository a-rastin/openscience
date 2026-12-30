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

STUDY_TYPE_LABELS = [
    "مشاهده‌ای",
    "گزارش مورد (Case Report)",
    "مجموعه موارد (Case Series)",
    "مقطعی (Cross-sectional)",
    "مورد-شاهدی (Case-control)",
    "هم‌گروهی (Cohort)",
    "آزمایشگاهی و پیش‌بالینی",
    "مداخله‌ای",
    "مروری",
    "نوع مطالعه را نمی‌دانم",
]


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


def callback_query(
    bot: Bot,
    *,
    callback_id: str,
    sender_id: int,
    message_id: int,
    data: str,
) -> CallbackQuery:
    return CallbackQuery.model_validate(
        {
            "id": callback_id,
            "from": {"id": sender_id, "is_bot": False, "first_name": "مشتری"},
            "chat_instance": "chat-instance-research",
            "message": private_message(
                bot, message_id=message_id, sender_id=sender_id, text="/start"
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


class RealResearchIntakeBackend:
    async def acknowledge(self, sender_id: int, kind: str, text: str):
        from access.models import Customer
        from access.views import _intake_action, _menu_response, view_response

        customer, _ = await sync_to_async(Customer.objects.get_or_create)(
            telegram_id=sender_id,
            defaults={"display_name": "مشتری"},
        )
        if kind == "message":
            if text == "/start":
                return (await sync_to_async(_menu_response)()).data
            from orders.intake import answer_active_intake

            result = await sync_to_async(answer_active_intake)(
                customer,
                text,
                retry_key=f"bot-message-{sender_id}-{text}",
            )
            return result
        if kind == "callback":
            if text == "view:shop":
                return (await sync_to_async(view_response)("shop", customer)).data
            action, separator, referenced = text.partition(":")
            if action == "intake" and separator:
                response = await sync_to_async(_intake_action)(
                    customer,
                    referenced,
                    {"retry_key": f"bot-callback-{sender_id}-{text}"},
                )
                return response.data
        return {"message": "درخواست شما دریافت شد."}


@pytest.mark.asyncio
@pytest.mark.django_db
async def test_research_project_intake_conversation_shows_ten_choices_and_skip_control():
    from access.models import Customer
    from bot.handlers import handle_callback, handle_message
    from orders.models import Order

    session = RecordingTelegramSession()
    bot = Bot(token="940308:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", session=session)
    backend = RealResearchIntakeBackend()
    sender_id = 940308

    await handle_message(
        private_message(bot, message_id=1, sender_id=sender_id, text="/start"),
        backend,
    )
    shop_button = next(
        button
        for button in inline_buttons(sent_messages(session)[-1])
        if button.callback_data == "view:shop"
    )
    await handle_callback(
        callback_query(
            bot,
            callback_id="shop",
            sender_id=sender_id,
            message_id=2,
            data=shop_button.callback_data,
        ),
        backend,
    )
    research_button = next(
        button
        for button in inline_buttons(sent_messages(session)[-1])
        if button.callback_data == "intake:start:research_proposal"
    )
    await handle_callback(
        callback_query(
            bot,
            callback_id="start-research",
            sender_id=sender_id,
            message_id=3,
            data=research_button.callback_data,
        ),
        backend,
    )
    assert (
        sent_messages(session)[-1].text
        == "نام دانشگاه محل انجام مطالعه را وارد کنید"
    )

    await handle_message(
        private_message(
            bot,
            message_id=4,
            sender_id=sender_id,
            text="دانشگاه تهران",
        ),
        backend,
    )
    assert sent_messages(session)[-1].text == "عنوان طرح تحقیقاتی را وارد کنید"

    await handle_message(
        private_message(
            bot,
            message_id=5,
            sender_id=sender_id,
            text="بررسی اثر تنفس عمیق",
        ),
        backend,
    )
    study_type_reply = sent_messages(session)[-1]
    study_buttons = inline_buttons(study_type_reply)
    assert [button.text for button in study_buttons[:-1]] == STUDY_TYPE_LABELS
    assert study_buttons[-1].text == "انصراف از فرم"
    assert all(
        len(button.callback_data.encode("utf-8")) <= 64
        for button in study_buttons
    )
    assert all(PERSIAN.search(button.text) for button in study_buttons)

    await handle_message(
        private_message(
            bot,
            message_id=6,
            sender_id=sender_id,
            text="نوع مطالعه را نمی‌دانم",
        ),
        backend,
    )
    assert (
        sent_messages(session)[-1].text
        == "نام و نام خانوادگی پژوهشگر اصلی را وارد کنید"
    )

    await handle_message(
        private_message(
            bot,
            message_id=7,
            sender_id=sender_id,
            text="دکتر زهرا کریمی",
        ),
        backend,
    )
    other_reply = sent_messages(session)[-1]
    assert (
        other_reply.text
        == "نام و نام خانوادگی سایر پژوهشگر(ان) را وارد کنید"
    )
    skip_button = next(
        button
        for button in inline_buttons(other_reply)
        if button.text == "رد کردن"
    )
    assert len(skip_button.callback_data.encode("utf-8")) <= 64

    await handle_callback(
        callback_query(
            bot,
            callback_id="skip-other",
            sender_id=sender_id,
            message_id=8,
            data=skip_button.callback_data,
        ),
        backend,
    )
    instructions_reply = sent_messages(session)[-1]
    assert instructions_reply.text == "توضیحات اضافه خود را وارد کنید"
    instructions_skip = next(
        button
        for button in inline_buttons(instructions_reply)
        if button.text == "رد کردن"
    )
    await handle_callback(
        callback_query(
            bot,
            callback_id="skip-instructions",
            sender_id=sender_id,
            message_id=9,
            data=instructions_skip.callback_data,
        ),
        backend,
    )
    discount_reply = sent_messages(session)[-1]
    assert discount_reply.text == "کد تخفیف خود را وارد کنید"
    discount_skip = next(
        button
        for button in inline_buttons(discount_reply)
        if button.text == "رد کردن"
    )
    await handle_callback(
        callback_query(
            bot,
            callback_id="skip-discount",
            sender_id=sender_id,
            message_id=10,
            data=discount_skip.callback_data,
        ),
        backend,
    )
    completed = sent_messages(session)[-1]
    assert "فرم سفارش تکمیل شد." in completed.text
    assert PERSIAN.search(completed.text)

    customer = await sync_to_async(Customer.objects.get)(telegram_id=sender_id)
    order = await sync_to_async(
        lambda: Order.objects.select_related("intake_draft").get(
            customer=customer
        )
    )()
    assert order.customer_id == customer.id
    assert order.title == "بررسی اثر تنفس عمیق"
    assert order.researcher_name == "دکتر زهرا کریمی"
    assert order.intake_completed is True
