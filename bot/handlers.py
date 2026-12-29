import os

from aiogram.types import CallbackQuery, Message

from bot.backend import Backend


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
    acknowledgement = await backend.acknowledge(
        sender.id, "message", message.text or ""
    )
    await message.answer(acknowledgement)


async def handle_callback(callback: CallbackQuery, backend: Backend) -> None:
    sender = callback.from_user
    if sender is None:
        raise ValueError("callback has no sender")
    acknowledgement = await backend.acknowledge(
        sender.id, "callback", callback.data or ""
    )
    await callback.answer(acknowledgement)
