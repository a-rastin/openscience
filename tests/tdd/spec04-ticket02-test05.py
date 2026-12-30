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


def sent_messages(session: RecordingTelegramSession) -> list[SendMessage]:
    return [call for call in session.calls if isinstance(call, SendMessage)]


def inline_buttons(message: SendMessage):
    markup = message.reply_markup
    if not isinstance(markup, InlineKeyboardMarkup):
        return []
    return [button for row in markup.inline_keyboard for button in row]


class RealIntakeBackend:
    def __init__(self) -> None:
        self.counter = 0

    def _key(self, prefix: str) -> str:
        self.counter += 1
        return f"bot-{prefix}-{self.counter}"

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
            from orders.intake import answer_active_intake

            return await sync_to_async(answer_active_intake)(
                customer, text, retry_key=self._key("message")
            )
        if kind == "callback":
            if text == "view:shop":
                from access.views import view_response

                return (await sync_to_async(view_response)("shop", customer)).data
            if text.startswith("intake:start:"):
                from orders.intake import start_intake

                offering = text.split(":")[2]
                return await sync_to_async(start_intake)(
                    customer, offering, retry_key=self._key("start")
                )
            if text.startswith("intake:answer:"):
                from orders.intake import answer_intake

                parts = text.split(":")
                reference, step, version = parts[2], parts[3], int(parts[4])
                answer = ":".join(parts[5:]) if len(parts) > 5 else None
                return await sync_to_async(answer_intake)(
                    customer,
                    reference,
                    step,
                    version,
                    answer,
                    retry_key=self._key("answer"),
                )
        return {"message": "درخواست شما دریافت شد."}


@pytest.mark.asyncio
@pytest.mark.django_db
async def test_persian_thesis_proposal_conversation_renders_all_questions_and_skip_button():
    from bot.handlers import handle_callback, handle_message

    session = RecordingTelegramSession()
    bot = Bot(token="940000:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", session=session)
    backend = RealIntakeBackend()
    sender_id = 940730
    message_id = 0

    async def send_text(text: str):
        nonlocal message_id
        message_id += 1
        await handle_message(
            private_message(
                bot, message_id=message_id, sender_id=sender_id, text=text
            ),
            backend,
        )
        return sent_messages(session)[-1]

    async def press(data: str):
        nonlocal message_id
        message_id += 1
        callback = CallbackQuery.model_validate(
            {
                "id": f"callback-{message_id}",
                "from": {
                    "id": sender_id,
                    "is_bot": False,
                    "first_name": "مشتری",
                },
                "chat_instance": f"chat-instance-{message_id}",
                "message": private_message(
                    bot, message_id=message_id, sender_id=sender_id, text="/start"
                ).model_dump(),
                "data": data,
            },
            context={"bot": bot},
        )
        return await handle_callback(callback, backend)

    await send_text("/start")
    await press("view:shop")
    shop_message = sent_messages(session)[-1]
    shop_buttons = inline_buttons(shop_message)
    assert len(shop_buttons) == 6
    assert all(PERSIAN.search(button.text) for button in shop_buttons)
    thesis_button = next(
        button
        for button in shop_buttons
        if button.callback_data == "intake:start:thesis_proposal"
    )

    started = await press(thesis_button.callback_data)
    start_reply = sent_messages(session)[-1]
    assert start_reply.text == "نام دانشگاه محل تحصیل خود را وارد کنید"
    assert PERSIAN.search(start_reply.text)
    assert any(
        button.text == "انصراف از فرم"
        and button.callback_data.startswith("intake:discard:")
        for button in inline_buttons(start_reply)
    )

    university_reply = await send_text("دانشگاه تهران")
    assert "مقطع تحصیلی خود را انتخاب کنید" in university_reply.text
    degree_labels = [button.text for button in inline_buttons(university_reply)]
    assert degree_labels == [
        "دکتری فوق تخصصی بالینی",
        "دکتری تخصصی بالینی",
        "دکتری حرفه‌ای",
        "PhD",
        "کارشناسی ارشد",
        "انصراف از فرم",
    ]
    degree_buttons = inline_buttons(university_reply)
    assert all(
        len(button.callback_data.encode("utf-8")) <= 64
        for button in degree_buttons
    )

    masters_button = next(
        button for button in degree_buttons if button.text == "کارشناسی ارشد"
    )
    major_reply_message = await press(masters_button.callback_data)
    major_reply = sent_messages(session)[-1]
    assert major_reply.text == "نام رشته تحصیلی خود را وارد کنید"

    title_reply = await send_text("زیست‌فناوری دریایی")
    assert title_reply.text == "عنوان پروپوزال خود را وارد کنید"

    study_reply = await send_text("عنوان پروپوزال هوشمند")
    assert study_reply.text == "نوع مطالعه خود را انتخاب کنید"
    study_buttons = inline_buttons(study_reply)
    assert [button.text for button in study_buttons] == [
        *STUDY_TYPE_LABELS,
        "انصراف از فرم",
    ]
    assert all(PERSIAN.search(button.text) for button in study_buttons)
    assert all(
        len(button.callback_data.encode("utf-8")) <= 64
        for button in study_buttons
    )
    unknown_button = next(
        button
        for button in study_buttons
        if button.text == "نوع مطالعه را نمی‌دانم"
    )
    await press(unknown_button.callback_data)
    student_reply = sent_messages(session)[-1]
    assert student_reply.text == "نام و نام خانوادگی دانشجو را وارد کنید"

    supervisors_reply = await send_text("سارا محمدی")
    assert supervisors_reply.text == "نام استاد(ان) راهنما خود را وارد کنید"

    advisors_reply = await send_text("دکتر رضایی، دکتر احمدی")
    assert advisors_reply.text == "نام استاد(ان) مشاور خود را وارد کنید"
    advisors_buttons = inline_buttons(advisors_reply)
    assert [button.text for button in advisors_buttons] == [
        "رد کردن",
        "انصراف از فرم",
    ]
    assert all(PERSIAN.search(button.text) for button in advisors_buttons)
    assert all(
        len(button.callback_data.encode("utf-8")) <= 64
        for button in advisors_buttons
    )
    skip_button = next(
        button for button in advisors_buttons if button.text == "رد کردن"
    )
    reference = started["draft"]["reference"]
    assert skip_button.callback_data == f"intake:answer:{reference}:advisors:8"

    await press(skip_button.callback_data)
    instructions_reply = sent_messages(session)[-1]
    assert instructions_reply.text == "توضیحات اضافه خود را وارد کنید"
    assert PERSIAN.search(instructions_reply.text)
    instructions_skip = next(
        button
        for button in inline_buttons(instructions_reply)
        if button.text == "رد کردن"
    )
    await press(instructions_skip.callback_data)
    discount_reply = sent_messages(session)[-1]
    assert discount_reply.text == "کد تخفیف خود را وارد کنید"
    assert PERSIAN.search(discount_reply.text)
    discount_skip = next(
        button
        for button in inline_buttons(discount_reply)
        if button.text == "رد کردن"
    )
    await press(discount_skip.callback_data)
    completed_reply = sent_messages(session)[-1]
    assert "فرم سفارش تکمیل شد." in completed_reply.text
    assert PERSIAN.search(completed_reply.text)

    from orders.models import IntakeDraft, Order

    order = await sync_to_async(Order.objects.select_related("degree").get)(
        reference=reference
    )
    draft = await sync_to_async(IntakeDraft.objects.get)(reference=reference)
    assert order.title == "عنوان پروپوزال هوشمند"
    assert order.intake_completed is True
    assert order.degree.key == "masters"
    assert draft.status == "completed"
    assert draft.current_step == "completed"
