import asyncio
import datetime
import time

import pytest
from aiogram import Bot
from aiogram.client.session.base import BaseSession
from aiogram.methods import GetUpdates
from aiogram.types import Update

NOW = datetime.datetime(2026, 12, 29, 9, 30, tzinfo=datetime.UTC)


class FailingBackend:
    def __init__(self) -> None:
        self.call_times: list[float] = []

    async def acknowledge(
        self,
        sender_id: int,
        kind: str,
        text: str,
        evidence: dict | None = None,
        update_id: int | None = None,
    ) -> str:
        self.call_times.append(time.monotonic())
        raise RuntimeError("temporary backend failure")


class PollingTelegramSession(BaseSession):
    def __init__(self) -> None:
        super().__init__()
        self.updates: list[Update] = []

    async def close(self) -> None:
        pass

    async def make_request(self, bot, method, timeout=None):
        if isinstance(method, GetUpdates):
            minimum = method.offset or 0
            return [update for update in self.updates if update.update_id >= minimum]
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


@pytest.mark.asyncio
async def test_transient_update_failures_back_off_exponentially_up_to_a_cap():
    from bot.poller import UpdatePoller

    session = PollingTelegramSession()
    bot = Bot(token="810000:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", session=session)
    session.updates = [private_update(bot, update_id=880503, sender_id=880503)]
    backend = FailingBackend()
    poller = UpdatePoller(
        bot,
        backend,
        retry_delay=0.01,
        max_retry_delay=0.03,
    )

    for _ in range(300):
        await poller.poll_once()
        if len(backend.call_times) >= 5:
            break
        await asyncio.sleep(0.002)

    assert len(backend.call_times) >= 5
    gaps = [
        later - earlier
        for earlier, later in zip(backend.call_times, backend.call_times[1:5])
    ]
    assert gaps[0] >= 0.008
    assert gaps[1] >= 0.017
    assert gaps[2] >= 0.027
    assert gaps[3] >= 0.027
    assert max(gaps) < 0.06
    assert poller.next_offset() == 880503
