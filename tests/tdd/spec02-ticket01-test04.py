import asyncio
import datetime

import pytest
from aiogram import Bot
from aiogram.client.session.base import BaseSession
from aiogram.methods import AnswerCallbackQuery, AnswerPreCheckoutQuery, GetUpdates, SendMessage
from aiogram.types import Chat, Message, Update

NOW = datetime.datetime(2026, 12, 29, 9, 30, tzinfo=datetime.UTC)


class ControlledBackend:
    def __init__(self) -> None:
        self.calls: list[tuple[int, int, str]] = []
        self.started_101 = asyncio.Event()
        self.release_101 = asyncio.Event()
        self.finished_103 = asyncio.Event()

    async def acknowledge(
        self,
        sender_id: int,
        kind: str,
        text: str,
        evidence: dict | None = None,
        update_id: int | None = None,
    ) -> str:
        self.calls.append((sender_id, update_id, kind))
        if update_id == 101:
            self.started_101.set()
            await self.release_101.wait()
        if update_id == 103:
            self.finished_103.set()
        return f"پاسخ {update_id}"


class PollingTelegramSession(BaseSession):
    def __init__(self) -> None:
        super().__init__()
        self.updates: list[Update] = []
        self.offsets: list[int | None] = []
        self.sent: list[str] = []

    async def close(self) -> None:
        pass

    async def make_request(self, bot, method, timeout=None):
        if isinstance(method, GetUpdates):
            self.offsets.append(method.offset)
            minimum = method.offset or 0
            return [update for update in self.updates if update.update_id >= minimum]
        if isinstance(method, SendMessage):
            self.sent.append(method.text)
            return Message(
                message_id=1,
                date=NOW,
                chat=Chat(id=method.chat_id, type="private"),
                text=method.text,
            )
        if isinstance(method, (AnswerCallbackQuery, AnswerPreCheckoutQuery)):
            return True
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
async def test_poller_keeps_offset_before_an_unfinished_update_and_resumes_after_durable_results():
    from bot.poller import UpdatePoller

    session = PollingTelegramSession()
    bot = Bot(token="810000:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", session=session)
    session.updates = [
        private_update(bot, update_id=101, sender_id=830101),
        private_update(bot, update_id=103, sender_id=830103),
    ]
    backend = ControlledBackend()
    poller = UpdatePoller(bot, backend)

    await poller.poll_once()
    await asyncio.wait_for(backend.started_101.wait(), timeout=2)
    await asyncio.wait_for(backend.finished_103.wait(), timeout=2)
    await wait_for(lambda: len(backend.calls) == 2)

    assert poller.next_offset() == 101
    assert session.offsets == [None]

    await poller.poll_once()
    await asyncio.sleep(0.01)
    assert session.offsets[-1] == 101
    assert all(offset is None or offset <= 101 for offset in session.offsets)
    assert len(backend.calls) == 2

    backend.release_101.set()
    await wait_for(lambda: poller.next_offset() == 104)

    await poller.poll_once()
    assert session.offsets[-1] == 104

    assert sorted(backend.calls) == [
        (830101, 101, "message"),
        (830103, 103, "message"),
    ]
