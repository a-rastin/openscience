import asyncio
import datetime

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
        if self.status >= 400 and not self._payload:
            raise AssertionError(f"unexpected HTTP {self.status}")

    async def __aenter__(self):
        return self

    async def __aexit__(self, *args):
        return False


class TimeoutAfterCommitResponse(FakeResponse):
    async def __aenter__(self):
        raise asyncio.TimeoutError("response timed out after commit")


class ScriptedHttpSession:
    requests: list[dict] = []
    handler = None

    def __init__(self, *args, **kwargs):
        pass

    async def __aenter__(self):
        return self

    async def __aexit__(self, *args):
        return False

    def post(self, url, headers=None, json=None):
        request = {"url": url, "headers": dict(headers or {}), "json": json}
        type(self).requests.append(request)
        return type(self).handler(request, len(type(self).requests))


class PollingTelegramSession(BaseSession):
    def __init__(self) -> None:
        super().__init__()
        self.updates: list[Update] = []
        self.sent: list[str] = []

    async def close(self):
        pass

    async def make_request(self, bot, method, timeout=None):
        if isinstance(method, GetUpdates):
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
        if isinstance(method, AnswerCallbackQuery):
            return True
        raise AssertionError(f"unexpected Telegram method: {method!r}")

    async def stream_content(self, *args, **kwargs):
        yield b""


def callback_update(bot: Bot, *, update_id: int, sender_id: int, reference: str) -> Update:
    return Update.model_validate(
        {
            "update_id": update_id,
            "callback_query": {
                "id": f"callback-{update_id}",
                "from": {"id": sender_id, "is_bot": False, "first_name": "مشتری"},
                "chat_instance": "chat-instance",
                "data": f"edit_title:{reference}:1",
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


async def run_retry_scenario(update_id: int, sender_id: int, reference: str):
    import aiohttp

    from bot.backend import HttpBackend
    from bot.poller import UpdatePoller

    ScriptedHttpSession.requests = []
    original_session = aiohttp.ClientSession
    aiohttp.ClientSession = ScriptedHttpSession
    try:
        session = PollingTelegramSession()
        bot = Bot(token="810000:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", session=session)
        session.updates = [
            callback_update(
                bot,
                update_id=update_id,
                sender_id=sender_id,
                reference=reference,
            )
        ]
        backend = HttpBackend("http://backend.test", "bot-token")
        poller = UpdatePoller(bot, backend, retry_delay=0.0, idle_delay=0.0)
        for _ in range(200):
            await poller.poll_once()
            if poller.next_offset() == update_id + 1:
                break
            await asyncio.sleep(0.005)
        await wait_for(lambda: len(ScriptedHttpSession.requests) >= 2)
        return ScriptedHttpSession.requests
    finally:
        aiohttp.ClientSession = original_session


@pytest.mark.asyncio
async def test_bot_retries_timeout_after_commit_and_precommit_failure_with_original_key_and_input():
    # Scenario A: timeout after the backend commits the edit.
    committed = {"commits": 0, "version": 1, "title": ""}
    reference_a = "opaque-order-840441"
    title_a = "عنوان پس از تایم‌اوت 840441"

    def timeout_handler(request, attempt):
        if attempt == 1:
            committed["commits"] += 1
            committed["version"] += 1
            committed["title"] = title_a
            return TimeoutAfterCommitResponse(200, {})
        return FakeResponse(
            200,
            {
                "view": "order_detail",
                "message": "جزئیات سفارش",
                "order": {
                    "reference": reference_a,
                    "title": committed["title"],
                    "version": committed["version"],
                },
            },
        )

    ScriptedHttpSession.handler = staticmethod(timeout_handler)
    requests_a = await run_retry_scenario(240441, 840441, reference_a)
    first_a, second_a = requests_a[0], requests_a[1]
    assert first_a["headers"]["Idempotency-Key"]
    assert second_a["headers"]["Idempotency-Key"] == first_a["headers"]["Idempotency-Key"]
    assert second_a["json"] == first_a["json"]
    assert first_a["json"]["update_id"] == 240441
    assert committed == {"commits": 1, "version": 2, "title": title_a}

    # Scenario B: temporary failure before the backend commits the edit.
    failed = {"commits": 0, "version": 1, "title": ""}
    reference_b = "opaque-order-840442"
    title_b = "عنوان تلاش مجدد 840442"

    def failure_handler(request, attempt):
        if attempt == 1:
            return FakeResponse(
                503,
                {
                    "reason": "temporary_failure",
                    "action": "retry_with_same_request",
                },
            )
        failed["commits"] += 1
        failed["version"] += 1
        failed["title"] = title_b
        return FakeResponse(
            200,
            {
                "view": "order_detail",
                "message": "جزئیات سفارش",
                "order": {
                    "reference": reference_b,
                    "title": failed["title"],
                    "version": failed["version"],
                },
            },
        )

    ScriptedHttpSession.handler = staticmethod(failure_handler)
    requests_b = await run_retry_scenario(240442, 840442, reference_b)
    first_b, second_b = requests_b[0], requests_b[1]
    assert second_b["headers"]["Idempotency-Key"] == first_b["headers"]["Idempotency-Key"]
    assert second_b["json"] == first_b["json"]
    assert first_b["json"]["update_id"] == 240442
    assert failed == {"commits": 1, "version": 2, "title": title_b}
