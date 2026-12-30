import asyncio
import datetime

import pytest
from aiogram import Bot
from aiogram.client.session.base import BaseSession
from aiogram.exceptions import TelegramNetworkError
from aiogram.methods import GetUpdates, SendMessage
from aiogram.types import Chat, Message, Update

NOW = datetime.datetime(2026, 12, 29, 9, 30, tzinfo=datetime.UTC)


class RecordingBackend:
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


class FlakySendSession(BaseSession):
    def __init__(self) -> None:
        super().__init__()
        self.updates: list[Update] = []
        self.send_attempts = 0
        self.sent: list[str] = []

    async def close(self) -> None:
        pass

    async def make_request(self, bot, method, timeout=None):
        if isinstance(method, GetUpdates):
            minimum = method.offset or 0
            return [update for update in self.updates if update.update_id >= minimum]
        if isinstance(method, SendMessage):
            self.send_attempts += 1
            if self.send_attempts == 1:
                raise TelegramNetworkError(
                    method=method,
                    message="Network error while sending message",
                )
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


async def wait_for(predicate, timeout: float = 1.0) -> None:
    deadline = asyncio.get_running_loop().time() + timeout
    while not predicate():
        if asyncio.get_running_loop().time() > deadline:
            raise AssertionError("timed out waiting for poller state")
        await asyncio.sleep(0.005)


@pytest.mark.asyncio
async def test_transient_delivery_failure_retries_response_without_repeating_business():
    from bot.poller import UpdatePoller

    session = FlakySendSession()
    bot = Bot(token="810000:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", session=session)
    session.updates = [private_update(bot, update_id=880502, sender_id=880502)]
    backend = RecordingBackend()
    poller = UpdatePoller(bot, backend, retry_delay=0.01)

    await poller.poll_once()
    await wait_for(lambda: session.send_attempts == 1)
    for _ in range(100):
        if poller.next_offset() == 880503:
            break
        await poller.poll_once()
        await asyncio.sleep(0.005)

    await wait_for(lambda: session.send_attempts == 2)
    assert poller.next_offset() == 880503
    assert backend.calls == [(880502, 880502, "message")]
    assert session.sent == ["پاسخ 880502"]
