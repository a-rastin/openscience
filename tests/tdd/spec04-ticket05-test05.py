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


def private_callback(bot: Bot, *, sender_id: int, data: str) -> CallbackQuery:
    return CallbackQuery.model_validate(
        {
            "id": f"callback-{data[:20]}",
            "from": {"id": sender_id, "is_bot": False, "first_name": "مشتری"},
            "chat_instance": "chat-instance-paper",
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


class RealPaperBackend:
    def __init__(self) -> None:
        self.counter = 0

    def _retry_key(self) -> str:
        self.counter += 1
        return f"paper-bot-{self.counter}"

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
            return await self._answer_message(customer, text)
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
            if text.startswith("intake:discard:"):
                from orders.intake import discard_intake

                parts = text.split(":")
                return await sync_to_async(discard_intake)(
                    customer,
                    parts[2],
                    int(parts[3]),
                    retry_key=self._retry_key(),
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

    async def _answer_message(self, customer, text: str):
        from orders.intake import InvalidAnswer, answer_active_intake

        try:
            return await sync_to_async(answer_active_intake)(
                customer, text, retry_key=self._retry_key()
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
        private_callback(bot, sender_id=sender_id, data=data),
        backend,
    )
    return sent_messages(session)[-1]


@pytest.mark.asyncio
@pytest.mark.django_db
async def test_persian_paper_conversation_renders_both_source_choices_and_upload_prompts():
    from bot.handlers import handle_message

    session = RecordingTelegramSession()
    bot = Bot(token="940000:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", session=session)
    backend = RealPaperBackend()
    sender_id = 940505

    await handle_message(
        private_message(bot, message_id=1, sender_id=sender_id, text="/start"),
        backend,
    )
    shop_reply = await click(bot, backend, sender_id, "view:shop")
    paper_button = next(
        button
        for button in inline_buttons(shop_reply)
        if button.callback_data == "intake:start:paper"
    )
    source_reply = await click(bot, backend, sender_id, paper_button.callback_data)
    assert source_reply.text == "منبع مقاله خود را انتخاب کنید"
    source_buttons = inline_buttons(source_reply)
    assert [button.text for button in source_buttons[:2]] == [
        "پایان‌نامه",
        "طرح تحقیقاتی",
    ]
    assert all(PERSIAN.search(button.text) for button in source_buttons)
    assert all(
        len(button.callback_data.encode("utf-8")) <= 64
        for button in source_buttons
    )
    thesis_button = next(
        button for button in source_buttons if button.text == "پایان‌نامه"
    )
    thesis_reply = await click(
        bot, backend, sender_id, thesis_button.callback_data
    )
    assert thesis_reply.text == "فایل پایان‌نامه خود را بارگذاری کنید"
    thesis_buttons = inline_buttons(thesis_reply)
    assert any(button.text == "انصراف از فرم" for button in thesis_buttons)

    await handle_message(
        private_message(
            bot,
            message_id=4,
            sender_id=sender_id,
            text="این متن به جای فایل است",
        ),
        backend,
    )
    rejected_reply = sent_messages(session)[-1]
    assert "پاسخ وارد شده معتبر نیست" in rejected_reply.text
    assert "فایل پایان‌نامه خود را بارگذاری کنید" in rejected_reply.text

    discard_button = next(
        button
        for button in inline_buttons(rejected_reply)
        if button.text == "انصراف از فرم"
    )
    discarded_reply = await click(
        bot, backend, sender_id, discard_button.callback_data
    )
    shop_button = next(
        button
        for button in inline_buttons(discarded_reply)
        if button.callback_data == "view:shop"
    )
    shop_reply = await click(bot, backend, sender_id, shop_button.callback_data)
    paper_button = next(
        button
        for button in inline_buttons(shop_reply)
        if button.callback_data == "intake:start:paper"
    )
    source_reply = await click(bot, backend, sender_id, paper_button.callback_data)
    research_button = next(
        button
        for button in inline_buttons(source_reply)
        if button.text == "طرح تحقیقاتی"
    )
    research_reply = await click(
        bot, backend, sender_id, research_button.callback_data
    )
    assert research_reply.text == "فایل طرح تحقیقاتی خود را بارگذاری کنید"
    assert PERSIAN.search(research_reply.text)
    assert any(
        button.text == "انصراف از فرم"
        for button in inline_buttons(research_reply)
    )
    assert all(
        len(button.callback_data.encode("utf-8")) <= 64
        for button in inline_buttons(research_reply)
    )
