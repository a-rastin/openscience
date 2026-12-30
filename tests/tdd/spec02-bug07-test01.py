import asyncio
import datetime

import pytest
from aiogram import Bot
from aiogram.client.session.base import BaseSession
from aiogram.methods import GetUpdates, SendMessage
from aiogram.types import Chat, Message, Update

NOW = datetime.datetime(2026, 12, 30, 9, 30, tzinfo=datetime.UTC)


class RecordingBackend:
    def __init__(self) -> None:
        self.calls: list[int] = []
        self.started_900802 = asyncio.Event()
        self.release_900802 = asyncio.Event()
        self.finished_900803 = asyncio.Event()

    async def acknowledge(
        self,
        sender_id: int,
        kind: str,
        text: str,
        evidence: dict | None = None,
        update_id: int | None = None,
    ) -> str:
        self.calls.append(update_id)
        if update_id == 900802:
            self.started_900802.set()
            await self.release_900802.wait()
        if update_id == 900803:
            self.finished_900803.set()
        return f"پاسخ {update_id}"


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
        if isinstance(method, SendMessage):
            return Message(
                message_id=1,
                date=NOW,
                chat=Chat(id=method.chat_id, type="private"),
                text=method.text,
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


async def wait_for(predicate, timeout: float = 2.0) -> None:
    deadline = asyncio.get_running_loop().time() + timeout
    while not predicate():
        if asyncio.get_running_loop().time() > deadline:
            raise AssertionError("timed out waiting for poller state")
        await asyncio.sleep(0.005)


@pytest.mark.asyncio
async def test_completed_updates_are_forgotten_below_the_acknowledged_offset():
    from bot.poller import UpdatePoller

    session = PollingTelegramSession()
    bot = Bot(token="810000:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", session=session)
    session.updates = [
        private_update(bot, update_id=update_id, sender_id=900700 + update_id)
        for update_id in range(900701, 900751)
    ]
    backend = RecordingBackend()
    poller = UpdatePoller(bot, backend)

    await poller.poll_once()
    await wait_for(lambda: len(backend.calls) == 50)
    await wait_for(lambda: poller.next_offset() == 900751)

    assert poller._states == {}
    assert poller._highest_received == 900750


@pytest.mark.asyncio
async def test_pruning_retains_unfinished_and_later_completed_updates():
    from bot.poller import UpdatePoller

    session = PollingTelegramSession()
    bot = Bot(token="810000:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", session=session)
    session.updates = [
        private_update(bot, update_id=900802, sender_id=900802),
        private_update(bot, update_id=900803, sender_id=900803),
    ]
    backend = RecordingBackend()
    poller = UpdatePoller(bot, backend)

    await poller.poll_once()
    await asyncio.wait_for(backend.started_900802.wait(), timeout=2)
    await asyncio.wait_for(backend.finished_900803.wait(), timeout=2)
    await wait_for(lambda: len(backend.calls) == 2)
    await wait_for(lambda: poller.next_offset() == 900802)

    assert poller._states == {900802: "running", 900803: "completed"}

    backend.release_900802.set()
    await wait_for(lambda: poller.next_offset() == 900804)

    assert poller._states == {}
    assert poller._highest_received == 900803
