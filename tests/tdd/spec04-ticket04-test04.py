import datetime
import re

import pytest
from aiogram import Bot
from aiogram.client.session.base import BaseSession
from aiogram.methods import AnswerCallbackQuery, SendMessage
from aiogram.types import CallbackQuery, Chat, Message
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


def sent_messages(session: RecordingTelegramSession) -> list[SendMessage]:
    return [call for call in session.calls if isinstance(call, SendMessage)]


class RealEditingBackend:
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
            file_reference = (evidence or {}).get("telegram_document", {}).get("file_id")
            if text or file_reference:
                from orders.intake import answer_active_intake

                return await sync_to_async(answer_active_intake)(
                    customer,
                    text,
                    retry_key=f"bot-{sender_id}-{text}-{file_reference}",
                    file_reference=file_reference,
                )
        if kind == "callback" and text.startswith("intake:start:"):
            from orders.intake import start_intake

            offering = text.split(":")[2]
            return await sync_to_async(start_intake)(
                customer, offering, retry_key=f"bot-start-{sender_id}-{offering}"
            )
        if kind == "callback" and text.startswith("intake:answer:"):
            from orders.intake import answer_intake

            parts = text.split(":")
            reference, step, version = parts[2], parts[3], int(parts[4])
            value = ":".join(parts[5:]) if len(parts) > 5 else None
            return await sync_to_async(answer_intake)(
                customer,
                reference,
                step,
                version,
                value,
                retry_key=f"bot-answer-{sender_id}-{text}",
            )
        return {"message": "درخواست شما دریافت شد."}


@pytest.mark.asyncio
@pytest.mark.django_db
async def test_persian_editing_conversation_accepts_document_upload_and_comments():
    from bot.handlers import handle_callback, handle_message
    from orders.models import FileReference, Order

    session = RecordingTelegramSession()
    bot = Bot(token="940000:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", session=session)
    backend = RealEditingBackend()

    for offset, (offering, upload_prompt, caption_comments) in enumerate(
        [
            (
                "proposal_editing",
                "فایل پروپوزال خود را بارگذاری کنید",
                True,
            ),
            (
                "thesis_editing",
                "فایل پایان‌نامه خود را بارگذاری کنید",
                False,
            ),
        ]
    ):
        sender_id = 940451 + offset
        original_file = f"telegram-file-{offering}-{sender_id}"
        comments_file = f"telegram-comments-{offering}-{sender_id}"

        await handle_message(
            private_message(
                bot, message_id=1 + offset * 10, sender_id=sender_id, text="/start"
            ),
            backend,
        )
        await handle_callback(
            CallbackQuery.model_validate(
                {
                    "id": f"callback-start-{sender_id}",
                    "from": {
                        "id": sender_id,
                        "is_bot": False,
                        "first_name": "مشتری",
                    },
                    "chat_instance": f"chat-instance-{sender_id}",
                    "message": private_message(
                        bot,
                        message_id=2 + offset * 10,
                        sender_id=sender_id,
                        text="فروشگاه",
                    ).model_dump(),
                    "data": f"intake:start:{offering}",
                },
                context={"bot": bot},
            ),
            backend,
        )
        first_reply = sent_messages(session)[-1]
        assert first_reply.text == upload_prompt
        assert PERSIAN.search(first_reply.text)

        draft = await sync_to_async(
            lambda: Order.objects.select_related("intake_draft")
            .get(intake_draft__customer__telegram_id=sender_id)
            .intake_draft
        )()
        order = await sync_to_async(Order.objects.get)(reference=draft.reference)
        original_step = (
            "proposal" if offering == "proposal_editing" else "thesis"
        )
        await sync_to_async(FileReference.objects.create)(
            order=order,
            reference=original_file,
            purpose=original_step,
            available=True,
        )
        await sync_to_async(FileReference.objects.create)(
            order=order,
            reference=comments_file,
            purpose="comments",
            available=True,
        )

        await handle_message(
            private_document(
                bot,
                message_id=3 + offset * 10,
                sender_id=sender_id,
                file_id=original_file,
            ),
            backend,
        )
        comments_reply = sent_messages(session)[-1]
        assert comments_reply.text == (
            "اصلاحات مدنظر خود را بنویسید یا در قالب فایل بارگذاری نمایید."
        )
        assert PERSIAN.search(comments_reply.text)

        if caption_comments:
            await handle_message(
                private_document(
                    bot,
                    message_id=4 + offset * 10,
                    sender_id=sender_id,
                    file_id=comments_file,
                    caption="اصلاحات نهایی",
                ),
                backend,
            )
        else:
            await handle_message(
                private_message(
                    bot,
                    message_id=4 + offset * 10,
                    sender_id=sender_id,
                    text="اصلاحات متنی",
                ),
                backend,
            )
        async def press(data: str) -> None:
            return await handle_callback(
                CallbackQuery.model_validate(
                    {
                        "id": f"callback-{data[:20]}",
                        "from": {
                            "id": sender_id,
                            "is_bot": False,
                            "first_name": "مشتری",
                        },
                        "chat_instance": f"chat-instance-{sender_id}",
                        "message": private_message(
                            bot,
                            message_id=5 + offset * 10,
                            sender_id=sender_id,
                            text="فروشگاه",
                        ).model_dump(),
                        "data": data,
                    },
                    context={"bot": bot},
                ),
                backend,
            )

        from aiogram.types import InlineKeyboardMarkup

        def inline_buttons(message: SendMessage):
            markup = message.reply_markup
            if not isinstance(markup, InlineKeyboardMarkup):
                return []
            return [button for row in markup.inline_keyboard for button in row]

        instructions_reply = sent_messages(session)[-1]
        assert instructions_reply.text == "توضیحات اضافه خود را وارد کنید"
        instructions_skip = next(
            button
            for button in inline_buttons(instructions_reply)
            if button.text == "رد کردن"
        )
        await press(instructions_skip.callback_data)
        discount_reply = sent_messages(session)[-1]
        assert discount_reply.text == "کد تخفیف خود را وارد کنید"
        discount_skip = next(
            button
            for button in inline_buttons(discount_reply)
            if button.text == "رد کردن"
        )
        await press(discount_skip.callback_data)
        completed_reply = sent_messages(session)[-1]
        assert "فرم سفارش تکمیل شد." in completed_reply.text

        await sync_to_async(draft.refresh_from_db)()
        answers = await sync_to_async(
            lambda: dict(draft.answers.values_list("field", "value"))
        )()
        assert draft.status == "completed"
        assert answers[original_step] == original_file
        if caption_comments:
            assert answers["comments"] == "اصلاحات نهایی"
            assert answers["comments_file"] == comments_file
        else:
            assert answers["comments"] == "اصلاحات متنی"
            assert "comments_file" not in answers
