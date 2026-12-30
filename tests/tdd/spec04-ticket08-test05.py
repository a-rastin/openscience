import datetime
import json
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


def private_photo(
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
        "photo": [
            {
                "file_id": file_id,
                "file_unique_id": f"unique-{file_id}",
                "width": 100,
                "height": 100,
                "file_size": 1024,
            }
        ],
    }
    if caption is not None:
        payload["caption"] = caption
    return Message.model_validate(payload, context={"bot": bot})


def private_callback(bot: Bot, *, sender_id: int, data: str) -> CallbackQuery:
    return CallbackQuery.model_validate(
        {
            "id": f"callback-{data[:20]}",
            "from": {"id": sender_id, "is_bot": False, "first_name": "مشتری"},
            "chat_instance": "chat-instance-optional",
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


class RealOptionalIntakeBackend:
    def __init__(self) -> None:
        self.counter = 0

    def _retry_key(self) -> str:
        self.counter += 1
        return f"optional-bot-{self.counter}"

    async def acknowledge(
        self, sender_id: int, kind: str, text: str, evidence: dict | None = None
    ):
        from access.models import Customer
        from orders.intake import (
            DiscountCodeRejected,
            DiscountRedemptionUncertain,
            IntakeRetryConflict,
            InvalidAnswer,
            answer_active_intake,
            answer_intake,
            start_intake,
        )

        customer, _ = await sync_to_async(Customer.objects.get_or_create)(
            telegram_id=sender_id,
            defaults={"display_name": "مشتری"},
        )

        def error_state(exc, reason: str, **extra):
            return {
                **exc.state,
                "reason": reason,
                "action": "resume_intake",
                **extra,
            }

        if kind == "message":
            if text == "/start":
                return {
                    "view": "menu",
                    "message": "منوی اصلی",
                    "buttons": [
                        {"text": "فروشگاه", "action": "view:shop"},
                    ],
                }
            file_reference = (evidence or {}).get("file_reference")
            try:
                return await sync_to_async(answer_active_intake)(
                    customer,
                    text,
                    retry_key=self._retry_key(),
                    file_reference=file_reference,
                )
            except InvalidAnswer as exc:
                return error_state(exc, "invalid_answer")
            except DiscountCodeRejected as exc:
                return error_state(
                    exc,
                    "discount_code_rejected",
                    redemption=exc.redemption,
                )
            except DiscountRedemptionUncertain as exc:
                return error_state(exc, "discount_redemption_uncertain")
            except IntakeRetryConflict:
                return {
                    "reason": "retry_key_conflict",
                    "action": "use_new_retry_key",
                }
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
                    return error_state(exc, "invalid_answer")
                except DiscountCodeRejected as exc:
                    return error_state(
                        exc,
                        "discount_code_rejected",
                        redemption=exc.redemption,
                    )
                except DiscountRedemptionUncertain as exc:
                    return error_state(
                        exc, "discount_redemption_uncertain"
                    )
        return {"message": "درخواست شما دریافت شد."}


@pytest.mark.asyncio
@pytest.mark.django_db
async def test_persian_optional_conversation_prompts_skip_rejects_attachments_and_shows_redemption(
    settings, monkeypatch, tmp_path
):
    from access.models import Customer
    from bot.handlers import handle_callback, handle_message
    from orders.models import IntakeDraft, Order

    wallet_state = tmp_path / "wallet.json"
    wallet_state.write_text(
        json.dumps(
            {
                "codes": {
                    "BAD": {
                        "status": "rejected",
                        "message": "کد تخفیف منقضی شده است.",
                    },
                    "GOOD": {
                        "status": "confirmed",
                        "credit": 60,
                        "message": "شصت استار به کیف پول اضافه شد.",
                    },
                },
                "calls": [],
                "idempotent": {},
                "grants": 0,
            }
        )
    )
    monkeypatch.setenv("WALLET_ADAPTER_STATE_FILE", str(wallet_state))
    settings.WALLET_REDEMPTION_ACTION = (
        "tests.harness.wallet_adapter.TestRedemptionAdapter"
    )

    session = RecordingTelegramSession()
    bot = Bot(token="940000:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", session=session)
    backend = RealOptionalIntakeBackend()
    sender_id = 940850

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

    started = await click("intake:start:research_proposal")
    assert started.text == "نام دانشگاه محل انجام مطالعه را وارد کنید"
    reference = started.reply_markup.inline_keyboard[0][0].callback_data
    assert reference is not None

    await send_text("دانشگاه تهران")
    await send_text("عنوان طرح تحقیقاتی")
    await send_text("مروری")
    await send_text("دکتر سارا کریمی")
    instructions_reply = await send_text("دکتر مریم احمدی")
    assert instructions_reply.text == "توضیحات اضافه خود را وارد کنید"
    assert PERSIAN.search(instructions_reply.text)
    instruction_buttons = inline_buttons(instructions_reply)
    assert [button.text for button in instruction_buttons] == [
        "رد کردن",
        "انصراف از فرم",
    ]
    assert all(
        len(button.callback_data.encode("utf-8")) <= 64
        for button in instruction_buttons
    )
    assert instruction_buttons[0].callback_data.endswith(":instructions:6")

    await handle_message(
        private_document(
            bot,
            message_id=3,
            sender_id=sender_id,
            file_id="doc-940850",
            caption="توضیحات در فایل",
        ),
        backend,
    )
    document_rejected = sent_messages(session)[-1]
    assert "پاسخ وارد شده معتبر نیست." in document_rejected.text
    assert "توضیحات اضافه خود را وارد کنید" in document_rejected.text

    await handle_message(
        private_photo(
            bot,
            message_id=4,
            sender_id=sender_id,
            file_id="photo-940850",
            caption="توضیحات در عکس",
        ),
        backend,
    )
    photo_rejected = sent_messages(session)[-1]
    assert "پاسخ وارد شده معتبر نیست." in photo_rejected.text
    assert "توضیحات اضافه خود را وارد کنید" in photo_rejected.text
    assert any(
        button.text == "رد کردن"
        for button in inline_buttons(photo_rejected)
    )

    discount_reply = await send_text("توضیحات لازم درباره طرح")
    assert discount_reply.text == "کد تخفیف خود را وارد کنید"
    assert PERSIAN.search(discount_reply.text)
    discount_buttons = inline_buttons(discount_reply)
    assert [button.text for button in discount_buttons] == [
        "رد کردن",
        "انصراف از فرم",
    ]
    assert all(
        len(button.callback_data.encode("utf-8")) <= 64
        for button in discount_buttons
    )
    assert discount_buttons[0].callback_data.endswith(":discount_code:7")

    rejected_code = await send_text("BAD")
    assert "کد تخفیف پذیرفته نشد" in rejected_code.text
    assert "کد تخفیف خود را وارد کنید" in rejected_code.text
    assert PERSIAN.search(rejected_code.text)
    assert any(
        button.text == "رد کردن"
        for button in inline_buttons(rejected_code)
    )

    customer = await sync_to_async(Customer.objects.get)(telegram_id=sender_id)
    order = await sync_to_async(
        lambda: Order.objects.select_related("intake_draft").get(
            customer=customer
        )
    )()
    draft = await sync_to_async(
        lambda: IntakeDraft.objects.prefetch_related("answers").get(
            order=order
        )
    )()
    answers = {answer.field: answer.value for answer in draft.answers.all()}
    assert answers["instructions"] == "توضیحات لازم درباره طرح"
    assert "discount_code" not in answers
    assert draft.current_step == "discount_code"

    completed_reply = await send_text("GOOD")
    assert "شصت استار به کیف پول اضافه شد." in completed_reply.text
    assert "فرم سفارش تکمیل شد." in completed_reply.text
    assert PERSIAN.search(completed_reply.text)

    await sync_to_async(draft.refresh_from_db)()
    await sync_to_async(order.refresh_from_db)()
    stored_answers = await sync_to_async(
        lambda: dict(draft.answers.values_list("field", "value"))
    )()
    assert stored_answers["instructions"] == "توضیحات لازم درباره طرح"
    assert stored_answers["discount_code"] == "GOOD"
    assert draft.status == "completed"
    assert draft.current_step == "completed"
    assert order.intake_completed is True
    assert order.title == "عنوان طرح"
    assert order.researcher_name == "دکتر سارا کریمی"
    assert await sync_to_async(
        lambda: draft.order.reference
    )() == draft.reference
    wallet = json.loads(wallet_state.read_text())
    assert wallet["grants"] == 1
    assert wallet["calls"][0]["idempotency_key"]
