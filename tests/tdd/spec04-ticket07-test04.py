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


def private_callback(bot: Bot, *, sender_id: int, data: str) -> CallbackQuery:
    return CallbackQuery.model_validate(
        {
            "id": f"callback-{data[:20]}",
            "from": {"id": sender_id, "is_bot": False, "first_name": "مشتری"},
            "chat_instance": "chat-instance-consent",
            "message": {
                "message_id": 1,
                "date": NOW,
                "chat": {"id": sender_id, "type": "private"},
                "from": {"id": sender_id, "is_bot": False, "first_name": "مشتری"},
                "text": "فروشگاه",
            },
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


class ConsentBackend:
    def __init__(self) -> None:
        self.counter = 0

    def _retry_key(self) -> str:
        self.counter += 1
        return f"consent-bot-{self.counter}"

    async def acknowledge(
        self, sender_id: int, kind: str, text: str, evidence: dict | None = None
    ):
        from access.models import Customer
        from orders.intake import InvalidAnswer, answer_intake

        customer = await sync_to_async(Customer.objects.get)(
            telegram_id=sender_id
        )
        if kind == "callback" and text.startswith("intake:answer:"):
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
            except InvalidAnswer as exc:
                return {
                    **exc.state,
                    "reason": "invalid_answer",
                    "action": "resume_intake",
                }
        return {"message": "درخواست شما دریافت شد."}


async def click(bot: Bot, backend, sender_id: int, data: str) -> SendMessage:
    from bot.handlers import handle_callback

    await handle_callback(
        private_callback(bot, sender_id=sender_id, data=data), backend
    )
    return sent_messages(bot.session)[-1]


@pytest.mark.asyncio
@pytest.mark.django_db
async def test_persian_consent_conversation_renders_terms_rejects_stale_and_records_affirmative():
    from access.models import Configuration, Customer
    from catalog.models import Degree
    from orders.models import (
        FileReference,
        IntakeAnswer,
        IntakeDraft,
        Order,
        SyntheticDataConsent,
    )

    first_terms = (
        "شرایط سنتتیک نخست: داده‌های شبیه‌سازی‌شده با برچسب‌گذاری دستی مدیر."
    )
    new_terms = (
        "شرایط سنتتیک تازه: شبیه‌سازی داده‌ها با شرایط به‌روز و برچسب‌گذاری مدیر."
    )
    await sync_to_async(Configuration.objects.update_or_create)(
        pk=1,
        defaults={
            "synthetic_data_terms": first_terms,
            "synthetic_data_terms_version": 2,
        },
    )
    sender_id = 940707
    customer = await sync_to_async(Customer.objects.create)(
        telegram_id=sender_id, display_name="مشتری ۹۴۰۷۰۷"
    )
    reference = "draft-consent-940707"
    degree = await sync_to_async(Degree.objects.get)(key="masters")
    order = await sync_to_async(Order.objects.create)(
        customer=customer,
        reference=reference,
        title="عنوان پایان‌نامه",
        offering="thesis",
        state="intake",
        degree=degree,
    )
    draft = await sync_to_async(IntakeDraft.objects.create)(
        customer=customer,
        order=order,
        reference=reference,
        offering="thesis",
        current_step="data",
        version=6,
        status="active",
    )
    proposal = await sync_to_async(FileReference.objects.create)(
        order=order, reference="consent-proposal-940707", purpose="proposal"
    )
    await sync_to_async(IntakeAnswer.objects.bulk_create)(
        [
            IntakeAnswer(draft=draft, field=field, value=value)
            for field, value in {
                "university": "دانشگاه تهران",
                "degree": degree.key,
                "major": "آمار",
                "proposal": proposal.reference,
                "findings": "no",
            }.items()
        ]
    )

    session = RecordingTelegramSession()
    bot = Bot(token="940000:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", session=session)
    backend = ConsentBackend()

    consent_reply = await click(
        bot, backend, sender_id, f"intake:answer:{reference}:data:6:no"
    )
    assert first_terms in consent_reply.text
    assert "داده‌های سنتتیک" in consent_reply.text
    assert PERSIAN.search(consent_reply.text)
    buttons = inline_buttons(consent_reply)
    assert [button.text for button in buttons] == ["بله", "انصراف از فرم"]
    assert all(
        len(button.callback_data.encode("utf-8")) <= 64 for button in buttons
    )
    yes_button = next(button for button in buttons if button.text == "بله")
    assert yes_button.callback_data.endswith(":consent:7:yes:2")

    await sync_to_async(
        Configuration.objects.filter(pk=1).update
    )(synthetic_data_terms=new_terms, synthetic_data_terms_version=3)

    stale_reply = await click(
        bot, backend, sender_id, yes_button.callback_data
    )
    assert "پاسخ وارد شده معتبر نیست." in stale_reply.text
    assert new_terms in stale_reply.text
    assert first_terms not in stale_reply.text
    stale_buttons = inline_buttons(stale_reply)
    assert [button.text for button in stale_buttons] == [
        "بله",
        "انصراف از فرم",
    ]
    new_yes_button = next(
        button for button in stale_buttons if button.text == "بله"
    )
    assert new_yes_button.callback_data.endswith(":consent:7:yes:3")
    assert (
        await sync_to_async(SyntheticDataConsent.objects.count)() == 0
    )

    completed = await click(
        bot, backend, sender_id, new_yes_button.callback_data
    )
    assert "فرم سفارش تکمیل شد." in completed.text

    consent = await sync_to_async(
        lambda: SyntheticDataConsent.objects.select_related(
            "order", "customer"
        ).get()
    )()
    assert consent.order_id == order.pk
    assert consent.customer_id == customer.pk
    assert consent.wording == new_terms
    assert consent.wording_version == 3
    assert consent.accepted_at is not None
