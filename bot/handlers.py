import os

from aiogram.types import (
    CallbackQuery,
    InlineKeyboardButton,
    InlineKeyboardMarkup,
    Message,
)

from bot.backend import Backend

PRIVATE_CHAT_PROMPT = (
    "برای مشاهده سفارش و پرداخت، لطفاً در چت خصوصی ربات پیام دهید."
)

_MENU_ACTIONS = {
    "فروشگاه": "view:shop",
    "سفارش\u200cهای من": "view:order_history",
    "کیف پول": "view:wallet",
    "قیمت\u200cها": "view:prices",
    "شرایط استفاده": "view:terms",
    "پشتیبانی": "view:support",
}


def _support_message() -> str:
    contacts = [
        value.strip()
        for value in (
            os.environ.get("SUPPORT_TELEGRAM_CONTACT", ""),
            os.environ.get("SUPPORT_EMAIL", ""),
        )
        if value.strip()
    ]
    return "پشتیبانی پرداخت:\n" + "\n".join(contacts)


def _render(
    result: str | dict,
) -> tuple[str, InlineKeyboardMarkup | None]:
    if isinstance(result, str):
        return result, None
    buttons = result.get("buttons") or []
    markup = (
        InlineKeyboardMarkup(
            inline_keyboard=[
                [
                    InlineKeyboardButton(
                        text=button["text"], callback_data=button["action"]
                    )
                ]
                for button in buttons
            ]
        )
        if buttons
        else None
    )
    return result["message"], markup


async def handle_message(message: Message, backend: Backend) -> None:
    sender = message.from_user
    if sender is None:
        raise ValueError("message has no sender")
    command = (message.text or "").split(maxsplit=1)
    if command and command[0] == "/paysupport":
        await message.answer(_support_message())
        return
    if message.chat.type != "private":
        await message.answer(PRIVATE_CHAT_PROMPT)
        return
    acknowledgement = await backend.acknowledge(
        sender.id, "message", message.text or ""
    )
    text, markup = _render(acknowledgement)
    await message.answer(text, reply_markup=markup)


async def handle_callback(callback: CallbackQuery, backend: Backend) -> None:
    sender = callback.from_user
    if sender is None:
        raise ValueError("callback has no sender")
    if callback.message is not None and callback.message.chat.type != "private":
        await callback.answer(PRIVATE_CHAT_PROMPT)
        return
    data = callback.data or ""
    acknowledgement = await backend.acknowledge(
        sender.id, "callback", _MENU_ACTIONS.get(data, data)
    )
    if isinstance(acknowledgement, str):
        await callback.answer(acknowledgement)
        return
    text, markup = _render(acknowledgement)
    if callback.message is not None:
        await callback.answer()
        await callback.message.answer(text, reply_markup=markup)
    else:
        await callback.answer(text)
