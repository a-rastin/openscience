import asyncio
import datetime
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))

from aiogram import Bot  # noqa: E402
from aiogram.client.session.base import BaseSession  # noqa: E402
from aiogram.methods import AnswerPreCheckoutQuery  # noqa: E402
from aiogram.types import PreCheckoutQuery  # noqa: E402

NOW = datetime.datetime(2026, 12, 30, 10, 0, tzinfo=datetime.UTC)


class RecordingTelegramSession(BaseSession):
    def __init__(self) -> None:
        super().__init__()
        self.answers: list[dict] = []

    async def close(self) -> None:
        pass

    async def make_request(self, bot, method, timeout=None):
        if isinstance(method, AnswerPreCheckoutQuery):
            self.answers.append(
                {
                    "pre_checkout_query_id": method.pre_checkout_query_id,
                    "ok": method.ok,
                    "error_message": method.error_message,
                }
            )
            return True
        raise AssertionError(f"unexpected Telegram method: {method!r}")

    async def stream_content(self, *args, **kwargs):
        yield b""


async def run(config: dict) -> dict:
    from bot import handlers
    from bot.backend import HttpBackend
    from bot.handlers import handle_pre_checkout_query

    handlers.PRE_CHECKOUT_TIMEOUT = float(config.get("timeout", 0.25))
    session = RecordingTelegramSession()
    bot = Bot(
        token="960000:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", session=session
    )
    query = PreCheckoutQuery.model_validate(
        {
            "id": config["query_id"],
            "from": {
                "id": int(config["sender_id"]),
                "is_bot": False,
                "first_name": "مشتری",
            },
            "currency": config.get("currency", "XTR"),
            "total_amount": int(config["total_amount"]),
            "invoice_payload": config["invoice_payload"],
        },
        context={"bot": bot},
    )
    backend = HttpBackend(config["base_url"], config["token"])
    await handle_pre_checkout_query(
        query, backend, update_id=config.get("update_id")
    )
    return {"answers": session.answers}


if __name__ == "__main__":
    print(json.dumps(asyncio.run(run(json.loads(sys.argv[1])))))
