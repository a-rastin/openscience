import asyncio
import os

from aiogram import Bot

from bot.backend import HttpBackend
from bot.poller import UpdatePoller


async def main() -> None:
    bot = Bot(token=os.environ["TELEGRAM_BOT_TOKEN"])
    backend = HttpBackend(
        os.environ["BOT_API_BASE_URL"],
        os.environ["BOT_API_TOKEN"],
    )
    poller = UpdatePoller(
        bot,
        backend,
        allowed_updates=["message", "callback_query", "pre_checkout_query"],
    )
    await poller.run_forever()


if __name__ == "__main__":
    asyncio.run(main())
