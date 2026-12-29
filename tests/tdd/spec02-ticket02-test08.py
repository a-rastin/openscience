import asyncio
import datetime
from collections import deque

import pytest
from aiogram import Bot
from aiogram.client.session.base import BaseSession
from aiogram.methods import AnswerCallbackQuery, GetUpdates, SendMessage
from aiogram.types import Chat, Message, Update

NOW = datetime.datetime(2026, 12, 29, 9, 30, tzinfo=datetime.UTC)


class FakeResponse:
    def __init__(self, status: int, payload: dict, headers: dict | None = None):
        self.status = status
        self._payload = payload
        self.headers = headers or {}

    async def json(self):
        return self._payload

    def raise_for_status(self):
        if self.status >= 400:
            raise AssertionError(f"unexpected HTTP {self.status}")

    async def __aenter__(self):
        return self

    async def __aexit__(self, *args):
        return False


class FakeHttpSession:
    requests: list[dict] = []
    responses: deque[FakeResponse] = deque()

    def __init__(self, *args, **kwargs):
        pass

    async def __aenter__(self):
        return self

    async def __aexit__(self, *args):
        return False

    def post(self, url, headers=None, json=None):
        type(self).requests.append(
            {"url": url, "headers": dict(headers or {}), "json": json}
        )
        return type(self).responses.popleft()


class PollingTelegramSession(BaseSession):
    def __init__(self) -> None:
        super().__init__()
        self.update: Update | None = None

    async def close(self):
        pass

    async def make_request(self, bot, method, timeout=None):
        if isinstance(method, GetUpdates):
            minimum = method.offset or 0
            if self.update is None or self.update.update_id < minimum:
                return []
            return [self.update]
        if isinstance(method, SendMessage):
            return Message(
                message_id=1,
                date=NOW,
                chat=Chat(id=method.chat_id, type="private"),
                text=method.text,
            )
        if isinstance(method, AnswerCallbackQuery):
            return True
        raise AssertionError(f"unexpected Telegram method: {method!r}")

    async def stream_content(self, *args, **kwargs):
        yield b""


def callback_update(bot: Bot, *, update_id: int, sender_id: int) -> Update:
    return Update.model_validate(
        {
            "update_id": update_id,
            "callback_query": {
                "id": f"callback-{update_id}",
                "from": {"id": sender_id, "is_bot": False, "first_name": "مشتری"},
                "chat_instance": "chat-instance",
                "data": "edit_title:opaque-order-830301:1",
                "message": {
                    "message_id": update_id,
                    "date": NOW,
                    "chat": {"id": sender_id, "type": "private"},
                    "from": {"id": sender_id, "is_bot": False, "first_name": "مشتری"},
                    "text": "سفارش",
                },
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
async def test_bot_retains_same_retry_key_and_input_across_retries_of_one_action(
    monkeypatch,
):
    import aiohttp

    from bot.backend import HttpBackend
    from bot.poller import UpdatePoller

    FakeHttpSession.requests = []
    FakeHttpSession.responses = deque(
        [
            FakeResponse(
                503,
                {"reason": "temporary_failure", "action": "retry_with_same_request"},
                {"X-Telegram-Update-Status": "failed"},
            ),
            FakeResponse(200, {"message": "درخواست شما دریافت شد."}),
        ]
    )
    monkeypatch.setattr(aiohttp, "ClientSession", FakeHttpSession)

    session = PollingTelegramSession()
    bot = Bot(token="810000:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", session=session)
    session.update = callback_update(bot, update_id=830301, sender_id=830301)
    backend = HttpBackend("http://backend.test", "bot-token")
    poller = UpdatePoller(bot, backend, retry_delay=0.0, idle_delay=0.0)

    await poller.poll_once()
    await wait_for(lambda: len(FakeHttpSession.requests) == 1)
    for _ in range(100):
        if len(FakeHttpSession.requests) == 2:
            break
        await poller.poll_once()
        await asyncio.sleep(0.005)
    await wait_for(lambda: len(FakeHttpSession.requests) == 2)

    first, second = FakeHttpSession.requests
    first_key = first["headers"].get("Idempotency-Key")
    second_key = second["headers"].get("Idempotency-Key")
    assert first_key
    assert second_key == first_key
    assert second["json"] == first["json"]
    assert first["json"]["update_id"] == 830301
    assert second["headers"]["X-Telegram-Update-Id"] == "830301"
