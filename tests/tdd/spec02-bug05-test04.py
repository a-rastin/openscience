import asyncio
import contextlib
import datetime

import pytest
from aiogram import Bot
from aiogram.client.session.base import BaseSession
from aiogram.exceptions import TelegramNetworkError
from aiogram.methods import GetUpdates, SendMessage
from aiogram.types import Chat, Message, Update

NOW = datetime.datetime(2026, 12, 29, 9, 30, tzinfo=datetime.UTC)


class RecordingBackend:
    async def acknowledge(
        self,
        sender_id: int,
        kind: str,
        text: str,
        evidence: dict | None = None,
        update_id: int | None = None,
    ) -> str:
        return f"پاسخ {update_id}"


class FailingPollSession(BaseSession):
    def __init__(self) -> None:
        super().__init__()
        self.updates: list[Update] = []
        self.poll_attempts = 0
        self.sent: list[str] = []

    async def close(self) -> None:
        pass

    async def make_request(self, bot, method, timeout=None):
        if isinstance(method, GetUpdates):
            self.poll_attempts += 1
            if self.poll_attempts == 1:
                raise TelegramNetworkError(
                    method=method,
                    message="Network error while polling updates",
                )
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
async def test_polling_transport_failure_keeps_run_forever_alive_and_recovers():
    from bot.poller import UpdatePoller

    session = FailingPollSession()
    bot = Bot(token="810000:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", session=session)
    session.updates = [private_update(bot, update_id=880504, sender_id=880504)]
    poller = UpdatePoller(
        bot,
        RecordingBackend(),
        retry_delay=0.01,
        max_retry_delay=0.02,
        idle_delay=0.001,
    )

    task = asyncio.create_task(poller.run_forever())
    try:
        deadline = asyncio.get_running_loop().time() + 1.0
        while poller.next_offset() != 880505:
            if task.done():
                await task
            if asyncio.get_running_loop().time() > deadline:
                raise AssertionError("run_forever did not recover after polling failure")
            await asyncio.sleep(0.005)
    finally:
        task.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await task

    assert session.poll_attempts >= 2
    assert session.sent == ["پاسخ 880504"]
