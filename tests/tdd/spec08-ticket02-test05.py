import datetime
import re

import pytest
from aiogram import Bot
from aiogram.client.session.base import BaseSession
from aiogram.methods import AnswerCallbackQuery, SendMessage
from aiogram.types import CallbackQuery, Chat, InlineKeyboardMarkup, Message
from asgiref.sync import sync_to_async

NOW = datetime.datetime(2026, 12, 30, 10, 30, tzinfo=datetime.UTC)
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


class RealTitleEditBackend:
    def __init__(self) -> None:
        self.counter = 0

    def _key(self, prefix: str) -> str:
        self.counter += 1
        return f"bot-{prefix}-{self.counter}"

    async def acknowledge(self, sender_id: int, kind: str, text: str):
        from access.models import Customer
        from orders import services as order_services

        customer, _ = await sync_to_async(Customer.objects.get_or_create)(
            telegram_id=sender_id,
            defaults={"display_name": "مشتری"},
        )
        if kind == "callback" and text.startswith("edit_title:"):
            parts = text.split(":")
            reference, version = parts[1], int(parts[2])
            return await sync_to_async(order_services.begin_title_edit_prompt)(
                customer, reference, version
            )
        if kind == "message":
            result = await sync_to_async(order_services.submit_title_edit_prompt)(
                customer, text, retry_key=self._key("message")
            )
            if result is not None:
                return result
        return {"message": "درخواست شما دریافت شد."}


@pytest.mark.asyncio
@pytest.mark.django_db
async def test_title_edit_prompt_asks_in_persian_and_returns_to_the_current_intake_step():
    from access.models import Customer
    from bot.handlers import handle_callback, handle_message
    from orders.models import IntakeAnswer, IntakeDraft, Order

    sender_id = 980701
    reference = "opaque-order-980701"
    old_title = "عنوان اولیه ویرایش 980701"
    new_title = "عنوان تازه ویرایش‌شده 980701"
    customer, _ = await sync_to_async(Customer.objects.get_or_create)(
        telegram_id=sender_id,
        defaults={"display_name": "مشتری"},
    )
    order = await sync_to_async(Order.objects.create)(
        customer=customer,
        reference=reference,
        title=old_title,
        state="intake",
        offering="thesis_proposal",
        version=1,
    )
    draft = await sync_to_async(IntakeDraft.objects.create)(
        customer=customer,
        order=order,
        reference=reference,
        offering="thesis_proposal",
        current_step="advisors",
        version=8,
        status="active",
    )
    for field, value in [
        ("university", "دانشگاه تهران"),
        ("degree", "masters"),
        ("major", "مهندسی برق"),
        ("title", old_title),
        ("study_type", "cohort"),
        ("student", "علی رضایی"),
        ("supervisors", "دکتر مریم احمدی"),
    ]:
        await sync_to_async(IntakeAnswer.objects.create)(
            draft=draft, field=field, value=value
        )

    session = RecordingTelegramSession()
    bot = Bot(token="970000:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", session=session)
    backend = RealTitleEditBackend()

    callback = CallbackQuery.model_validate(
        {
            "id": "callback-edit-title-980701",
            "from": {
                "id": sender_id,
                "is_bot": False,
                "first_name": "مشتری",
            },
            "chat_instance": "chat-instance-980701",
            "message": private_message(
                bot,
                message_id=1,
                sender_id=sender_id,
                text=f"سفارش {reference}",
            ).model_dump(),
            "data": f"edit_title:{reference}:1",
        },
        context={"bot": bot},
    )
    await handle_callback(callback, backend)

    prompt = sent_messages(session)[-1]
    assert prompt.text and PERSIAN.search(prompt.text)
    assert "عنوان" in prompt.text
    assert f"edit_title:{reference}" not in prompt.text

    await handle_message(
        private_message(
            bot,
            message_id=2,
            sender_id=sender_id,
            text=new_title,
        ),
        backend,
    )
    current_step = sent_messages(session)[-1]
    assert current_step.text == "نام استاد(ان) مشاور خود را وارد کنید"
    buttons = inline_buttons(current_step)
    assert [button.text for button in buttons] == [
        "رد کردن",
        "انصراف از فرم",
    ]
    assert all(PERSIAN.search(button.text) for button in buttons)
    assert buttons[0].callback_data == f"intake:answer:{reference}:advisors:8"

    stored_order = await sync_to_async(Order.objects.get)(pk=order.pk)
    assert stored_order.title == new_title
    assert stored_order.version == 2
    stored_draft = await sync_to_async(IntakeDraft.objects.get)(pk=draft.pk)
    assert stored_draft.current_step == "advisors"
    assert stored_draft.version == 8
    assert stored_draft.status == "active"
    answers = await sync_to_async(
        lambda: dict(
            IntakeAnswer.objects.filter(draft=stored_draft).values_list(
                "field", "value"
            )
        )
    )()
    assert answers == {
        "university": "دانشگاه تهران",
        "degree": "masters",
        "major": "مهندسی برق",
        "title": new_title,
        "study_type": "cohort",
        "student": "علی رضایی",
        "supervisors": "دکتر مریم احمدی",
    }
