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


def private_document(
    bot: Bot,
    *,
    message_id: int,
    sender_id: int,
    file_id: str,
    caption: str | None = None,
) -> Message:
    payload = {
        "message_id": message_id,
        "date": NOW,
        "chat": {"id": sender_id, "type": "private"},
        "from": {"id": sender_id, "is_bot": False, "first_name": "مشتری"},
        "document": {
            "file_id": file_id,
            "file_unique_id": f"unique-{file_id}",
            "file_size": 1024,
            "file_name": "document.pdf",
        },
    }
    if caption is not None:
        payload["caption"] = caption
    return Message.model_validate(payload, context={"bot": bot})


def private_callback(bot: Bot, *, sender_id: int, data: str) -> CallbackQuery:
    return CallbackQuery.model_validate(
        {
            "id": f"callback-{data[:20]}",
            "from": {"id": sender_id, "is_bot": False, "first_name": "مشتری"},
            "chat_instance": "chat-instance-thesis",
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


class RealThesisBackend:
    def __init__(self) -> None:
        self.counter = 0

    def _retry_key(self) -> str:
        self.counter += 1
        return f"thesis-bot-{self.counter}"

    async def acknowledge(
        self, sender_id: int, kind: str, text: str, evidence: dict | None = None
    ):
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
            return await self._answer_message(
                customer, text, (evidence or {}).get("telegram_document", {}).get("file_id")
            )
        if kind == "callback":
            if text == "view:shop":
                from access.views import view_response

                return (await sync_to_async(view_response)("shop", customer)).data
            if text.startswith("intake:start:"):
                from orders.intake import start_intake

                offering = text.split(":")[2]
                return await sync_to_async(start_intake)(
                    customer, offering, retry_key=self._retry_key()
                )
            if text.startswith("intake:answer:"):
                from orders.intake import answer_intake

                parts = text.split(":")
                reference, step, version = parts[2], parts[3], int(parts[4])
                value = ":".join(parts[5:]) if len(parts) > 5 else None
                try:
                    return await sync_to_async(answer_intake)(
                        customer,
                        reference,
                        step,
                        version,
                        value,
                        retry_key=self._retry_key(),
                    )
                except Exception as exc:
                    from orders.intake import InvalidAnswer

                    if isinstance(exc, InvalidAnswer):
                        return {
                            **exc.state,
                            "reason": "invalid_answer",
                            "action": "resume_intake",
                        }
                    raise
        return {"message": "درخواست شما دریافت شد."}

    async def _answer_message(
        self, customer, text: str, file_reference: str | None = None
    ):
        from orders.intake import InvalidAnswer, answer_active_intake

        try:
            return await sync_to_async(answer_active_intake)(
                customer,
                text,
                retry_key=self._retry_key(),
                file_reference=file_reference,
            )
        except InvalidAnswer as exc:
            return {
                **exc.state,
                "reason": "invalid_answer",
                "action": "resume_intake",
            }


async def click(bot: Bot, backend, sender_id: int, data: str) -> SendMessage:
    from bot.handlers import handle_callback

    session = bot.session
    await handle_callback(
        private_callback(bot, sender_id=sender_id, data=data), backend
    )
    return sent_messages(session)[-1]


@pytest.mark.asyncio
@pytest.mark.django_db
async def test_persian_thesis_conversation_asks_findings_and_data_with_upload_prompts():
    from bot.handlers import handle_message
    from orders.models import FileReference, IntakeDraft, Order

    session = RecordingTelegramSession()
    bot = Bot(token="940000:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", session=session)
    backend = RealThesisBackend()
    sender_id = 940605

    await handle_message(
        private_message(bot, message_id=1, sender_id=sender_id, text="/start"),
        backend,
    )
    shop_reply = await click(bot, backend, sender_id, "view:shop")
    thesis_button = next(
        button
        for button in inline_buttons(shop_reply)
        if button.callback_data == "intake:start:thesis"
    )
    assert thesis_button.text == "نگارش پایان‌نامه"
    started = await click(bot, backend, sender_id, thesis_button.callback_data)
    assert started.text == "نام دانشگاه محل تحصیل خود را وارد کنید"

    await handle_message(
        private_message(
            bot,
            message_id=2,
            sender_id=sender_id,
            text="دانشگاه صنعتی شریف",
        ),
        backend,
    )
    degree_reply = sent_messages(session)[-1]
    assert "مقطع تحصیلی خود را انتخاب کنید" in degree_reply.text
    masters_button = next(
        button
        for button in inline_buttons(degree_reply)
        if button.text == "کارشناسی ارشد"
    )
    await click(bot, backend, sender_id, masters_button.callback_data)
    major_reply = sent_messages(session)[-1]
    assert major_reply.text == "نام رشته تحصیلی خود را وارد کنید"

    await handle_message(
        private_message(
            bot,
            message_id=3,
            sender_id=sender_id,
            text="هوش مصنوعی پزشکی",
        ),
        backend,
    )
    proposal_reply = sent_messages(session)[-1]
    assert proposal_reply.text == "فایل پروپوزال خود را بارگذاری کنید"
    assert PERSIAN.search(proposal_reply.text)

    draft = await sync_to_async(
        lambda: IntakeDraft.objects.select_related("order")
        .get(customer__telegram_id=sender_id, status="active")
    )()
    order = await sync_to_async(Order.objects.get)(pk=draft.order_id)
    proposal_file = "telegram-proposal-940605"
    await sync_to_async(FileReference.objects.create)(
        order=order,
        reference=proposal_file,
        purpose="proposal",
        available=True,
    )
    await handle_message(
        private_document(
            bot,
            message_id=4,
            sender_id=sender_id,
            file_id=proposal_file,
        ),
        backend,
    )
    findings_reply = sent_messages(session)[-1]
    assert findings_reply.text == (
        "آیا فصل یافته‌های پایان‌نامه شما نوشته شده است؟"
    )
    assert PERSIAN.search(findings_reply.text)
    findings_buttons = inline_buttons(findings_reply)
    assert [button.text for button in findings_buttons] == [
        "بله",
        "خیر",
        "انصراف از فرم",
    ]
    assert all(
        len(button.callback_data.encode("utf-8")) <= 64
        for button in findings_buttons
    )
    findings_no = next(
        button for button in findings_buttons if button.text == "خیر"
    )
    await click(bot, backend, sender_id, findings_no.callback_data)
    data_reply = sent_messages(session)[-1]
    assert data_reply.text == "آیا داده‌های مطالعه شما آماده می‌باشد؟"
    assert PERSIAN.search(data_reply.text)
    data_buttons = inline_buttons(data_reply)
    assert [button.text for button in data_buttons] == [
        "بله",
        "خیر",
        "انصراف از فرم",
    ]
    assert all(
        len(button.callback_data.encode("utf-8")) <= 64
        for button in data_buttons
    )
    data_yes = next(
        button for button in data_buttons if button.text == "بله"
    )
    await click(bot, backend, sender_id, data_yes.callback_data)
    upload_reply = sent_messages(session)[-1]
    assert upload_reply.text == "داده‌های مطالعه را ارسال کنید."
    assert PERSIAN.search(upload_reply.text)
    assert any(
        button.text == "انصراف از فرم"
        for button in inline_buttons(upload_reply)
    )

    await handle_message(
        private_message(
            bot,
            message_id=5,
            sender_id=sender_id,
            text="این متن به جای فایل است",
        ),
        backend,
    )
    rejected_reply = sent_messages(session)[-1]
    assert "پاسخ وارد شده معتبر نیست." in rejected_reply.text
    assert "داده‌های مطالعه را ارسال کنید." in rejected_reply.text

    data_file = "telegram-data-940605"
    await sync_to_async(FileReference.objects.create)(
        order=order,
        reference=data_file,
        purpose="data_file",
        available=True,
    )
    await handle_message(
        private_document(
            bot,
            message_id=6,
            sender_id=sender_id,
            file_id=data_file,
        ),
        backend,
    )
    completed_reply = sent_messages(session)[-1]
    assert "فرم سفارش تکمیل شد." in completed_reply.text
    assert "سنتتیک" not in completed_reply.text
    assert "کد تخفیف" not in completed_reply.text

    await sync_to_async(order.refresh_from_db)()
    await sync_to_async(draft.refresh_from_db)()
    answers = await sync_to_async(
        lambda: dict(draft.answers.values_list("field", "value"))
    )()
    assert order.intake_completed is True
    assert draft.status == "completed"
    assert answers["findings"] == "no"
    assert answers["data"] == "yes"
    assert answers["data_file"] == data_file
    assert "consent" not in answers
