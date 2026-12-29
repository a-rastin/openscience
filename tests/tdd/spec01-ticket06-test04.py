import datetime
import os

import pytest

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "openscience.settings")
os.environ.setdefault("SECRET_KEY", "test-secret-key")
os.environ.setdefault("ALLOWED_HOSTS", "testserver,localhost")
os.environ.setdefault("BOT_API_TOKEN", "test-bot-api-token")
os.environ.setdefault("TELEGRAM_BOT_TOKEN", "test-telegram-bot-token")
os.environ.setdefault("TELEGRAM_BOT_USERNAME", "test_bot")
os.environ.setdefault("DB_NAME", "openscience_test")
os.environ.setdefault("DB_USER", "openscience_test")
os.environ.setdefault("DB_PASSWORD", "test-db-password")
os.environ.setdefault("DB_HOST", "localhost")
os.environ.setdefault("DB_PORT", "5432")

import django

django.setup()

from aiogram import Bot  # noqa: E402
from aiogram.client.session.base import BaseSession  # noqa: E402
from aiogram.methods import AnswerCallbackQuery, SendMessage  # noqa: E402
from aiogram.types import CallbackQuery, Chat, Message  # noqa: E402

from orders.services import format_tehran_datetime  # noqa: E402

NOW = datetime.datetime(2026, 12, 29, 9, 30, tzinfo=datetime.UTC)
UTC_INSTANT = datetime.datetime(2025, 3, 20, 21, 0, tzinfo=datetime.UTC)
TEHRAN_SOLAR_HIJRI = "۱۴۰۴/۰۱/۰۱ ۰۰:۳۰"
OWNER_ID = 810604
REFERENCE = "opaque-order-810604"
TITLE = "عنوان سفارش ۸۱۰۶۰۴"
RESEARCHER = "پژوهشگر سفارش ۸۱۰۶۰۴"


class OrderDetailBackend:
    def __init__(self) -> None:
        self.calls: list[tuple[int, str, str]] = []
        self.stored_utc_instant = UTC_INSTANT

    async def acknowledge(self, sender_id: int, kind: str, text: str) -> str | dict:
        self.calls.append((sender_id, kind, text))
        detail = {
            "view": "order_detail",
            "message": "\n".join(
                [
                    "جزئیات سفارش",
                    f"عنوان: {TITLE}",
                    f"پژوهشگر: {RESEARCHER}",
                    f"مهلت تحویل: {format_tehran_datetime(self.stored_utc_instant)}",
                ]
            ),
            "order": {
                "reference": REFERENCE,
                "title": TITLE,
                "researcher_name": RESEARCHER,
                "version": 1,
            },
            "buttons": [
                {
                    "text": "پرداخت تسویه\u200cحساب",
                    "action": f"pay:final_payment:{REFERENCE}",
                }
            ],
        }
        return detail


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


def private_callback(
    bot: Bot, *, callback_id: str, sender_id: int, data: str
) -> CallbackQuery:
    return CallbackQuery.model_validate(
        {
            "id": callback_id,
            "from": {"id": sender_id, "is_bot": False, "first_name": "مشتری"},
            "chat_instance": f"chat-instance-{callback_id}",
            "message": private_message(
                bot, message_id=81, sender_id=sender_id, text="/subscriptions"
            ).model_dump(),
            "data": data,
        },
        context={"bot": bot},
    )


def rendered_content(session: RecordingTelegramSession) -> str:
    parts: list[str] = []
    for call in session.calls:
        if isinstance(call, AnswerCallbackQuery) and call.text:
            parts.append(call.text)
        if isinstance(call, SendMessage):
            parts.append(call.text)
            markup = call.reply_markup
            for row in getattr(markup, "inline_keyboard", []) or []:
                for button in row:
                    parts.extend(
                        value
                        for value in (button.text, button.url, button.callback_data)
                        if value
                    )
    return "\n".join(parts)


@pytest.mark.asyncio
async def test_order_detail_renders_tehran_solar_hijri_datetime_without_changing_stored_utc_instant():
    from bot.backend import Backend
    from bot.handlers import handle_callback

    session = RecordingTelegramSession()
    bot = Bot(token="810000:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", session=session)
    backend: Backend = OrderDetailBackend()

    await handle_callback(
        private_callback(
            bot,
            callback_id="callback-order-detail-date",
            sender_id=OWNER_ID,
            data=f"order:{REFERENCE}",
        ),
        backend,
    )

    assert backend.calls[-1] == (OWNER_ID, "callback", f"order:{REFERENCE}")
    sent = [call for call in session.calls if isinstance(call, SendMessage)]
    assert sent, "Order detail must reach Telegram"
    detail = sent[-1]
    assert detail.text
    assert TITLE in detail.text
    assert RESEARCHER in detail.text
    assert "مهلت تحویل:" in detail.text
    assert TEHRAN_SOLAR_HIJRI in detail.text

    rendered = rendered_content(session)
    assert TEHRAN_SOLAR_HIJRI in rendered
    assert "2025-03-20" not in rendered
    assert "21:00" not in rendered
    assert "2025" not in rendered

    assert backend.stored_utc_instant == UTC_INSTANT
    assert backend.stored_utc_instant.utcoffset() == datetime.timedelta(0)
    assert backend.stored_utc_instant.isoformat() == "2025-03-20T21:00:00+00:00"
