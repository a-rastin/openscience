import asyncio
import os

from aiogram import Bot, Dispatcher, Router
from aiogram.types import CallbackQuery, Message

from bot.backend import HttpBackend
from bot.handlers import handle_callback, handle_message


async def main() -> None:
    bot = Bot(token=os.environ["TELEGRAM_BOT_TOKEN"])
    backend = HttpBackend(
        os.environ["BOT_API_BASE_URL"],
        os.environ["BOT_API_TOKEN"],
    )
    router = Router()

    @router.message()
    async def on_message(message: Message) -> None:
        await handle_message(message, backend)

    @router.callback_query()
    async def on_callback(callback: CallbackQuery) -> None:
        await handle_callback(callback, backend)

    dispatcher = Dispatcher()
    dispatcher.include_router(router)
    await dispatcher.start_polling(bot)


if __name__ == "__main__":
    asyncio.run(main())
