import os

from aiogram.types import CallbackQuery, Message

from bot.backend import Backend

PRIVATE_CHAT_PROMPT = (
    "برای مشاهده سفارش و پرداخت، لطفاً در چت خصوصی ربات پیام دهید."
)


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
    await message.answer(acknowledgement)


async def handle_callback(callback: CallbackQuery, backend: Backend) -> None:
    sender = callback.from_user
    if sender is None:
        raise ValueError("callback has no sender")
    if callback.message is not None and callback.message.chat.type != "private":
        await callback.answer(PRIVATE_CHAT_PROMPT)
        return
    acknowledgement = await backend.acknowledge(
        sender.id, "callback", callback.data or ""
    )
    await callback.answer(acknowledgement)
