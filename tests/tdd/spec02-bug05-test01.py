import asyncio
import datetime
import logging

import pytest
from aiogram import Bot
from aiogram.client.session.base import BaseSession
from aiogram.exceptions import TelegramForbiddenError
from aiogram.methods import GetUpdates, SendMessage
from aiogram.types import Chat, Message, Update

NOW = datetime.datetime(2026, 12, 29, 9, 30, tzinfo=datetime.UTC)


class PermanentFailureBackend:
    def __init__(self) -> None:
        self.calls: list[tuple[int, int | None, str]] = []

    async def acknowledge(
        self,
        sender_id: int,
        kind: str,
        text: str,
        evidence: dict | None = None,
        update_id: int | None = None,
    ) -> str:
        self.calls.append((sender_id, update_id, kind))
        return f"پاسخ {update_id}"


class BlockedCustomerSession(BaseSession):
    def __init__(self) -> None:
        super().__init__()
        self.updates: list[Update] = []

    async def close(self) -> None:
        pass

    async def make_request(self, bot, method, timeout=None):
        if isinstance(method, GetUpdates):
            minimum = method.offset or 0
            return [update for update in self.updates if update.update_id >= minimum]
        if isinstance(method, SendMessage):
            raise TelegramForbiddenError(
                method=method,
                message="Forbidden: bot was blocked by the user",
            )
        raise AssertionError(f"unexpected Telegram method: {method!r}")

    async def stream_content(self, *args, **kwargs):
        yield b""


def private_update(bot: Bot, *, update_id: int, sender_id: int) -> Update:
    return Update.model_validate(
        {
            "update_id": update_id,
            "message": {
                "message_id": update_id,
                "date": NOW,
                "chat": {"id": sender_id, "type": "private"},
                "from": {
                    "id": sender_id,
                    "is_bot": False,
                    "first_name": "مشتری",
                },
                "text": f"پیام {update_id}",
            },
        },
        context={"bot": bot},
    )


async def wait_for(predicate, timeout: float = 1.0) -> None:
    deadline = asyncio.get_running_loop().time() + timeout
    while not predicate():
        if asyncio.get_running_loop().time() > deadline:
            raise AssertionError("timed out waiting for poller state")
        await asyncio.sleep(0.005)


@pytest.mark.asyncio
async def test_permanent_telegram_delivery_error_completes_update_and_records_failure(
    caplog,
):
    from bot.poller import UpdatePoller

    session = BlockedCustomerSession()
    bot = Bot(token="810000:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", session=session)
    session.updates = [private_update(bot, update_id=880501, sender_id=880501)]
    backend = PermanentFailureBackend()
    poller = UpdatePoller(bot, backend, retry_delay=0.01)

    with caplog.at_level(logging.ERROR):
        await poller.poll_once()
        await wait_for(lambda: len(backend.calls) == 1)
        await asyncio.sleep(0.05)
        await poller.poll_once()

        assert poller.next_offset() == 880502
        assert backend.calls == [(880501, 880501, "message")]

    assert "permanent_telegram_delivery_failure" in caplog.text
    assert "880501" in caplog.text
    assert "TelegramForbiddenError" in caplog.text
