from aiogram.types import CallbackQuery, Message

from bot.backend import Backend


async def handle_message(message: Message, backend: Backend) -> None:
    sender = message.from_user
    if sender is None:
        raise ValueError("message has no sender")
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
