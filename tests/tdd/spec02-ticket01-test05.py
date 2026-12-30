import asyncio
import datetime

import pytest
from aiogram import Bot
from aiogram.client.session.base import BaseSession
from aiogram.methods import (
    AnswerCallbackQuery,
    AnswerPreCheckoutQuery,
    GetUpdates,
    SendMessage,
)
from aiogram.types import Chat, Message, Update

NOW = datetime.datetime(2026, 12, 29, 9, 30, tzinfo=datetime.UTC)


class StallingBackend:
    def __init__(self) -> None:
        self.calls: list[tuple[int, int | None, str]] = []
        self.started_201 = asyncio.Event()
        self.release_201 = asyncio.Event()

    async def acknowledge(
        self,
        sender_id: int,
        kind: str,
        text: str,
        evidence: dict | None = None,
        update_id: int | None = None,
    ) -> str | dict:
        self.calls.append((sender_id, update_id, kind))
        if update_id == 201:
            self.started_201.set()
            await self.release_201.wait()
        if kind == "pre_checkout_query":
            return {"ok": True}
        return f"پاسخ {update_id}"


class PollingTelegramSession(BaseSession):
    def __init__(self) -> None:
        super().__init__()
        self.updates: list[Update] = []
        self.offsets: list[int | None] = []
        self.precheckout_answers: list[tuple[str, bool, str | None]] = []

    async def close(self) -> None:
        pass

    async def make_request(self, bot, method, timeout=None):
        if isinstance(method, GetUpdates):
            self.offsets.append(method.offset)
            minimum = method.offset or 0
            return [update for update in self.updates if update.update_id >= minimum]
        if isinstance(method, SendMessage):
            return Message(
                message_id=1,
                date=NOW,
                chat=Chat(id=method.chat_id, type="private"),
                text=method.text,
            )
        if isinstance(method, AnswerPreCheckoutQuery):
            self.precheckout_answers.append(
                (method.pre_checkout_query_id, method.ok, method.error_message)
            )
            return True
        if isinstance(method, AnswerCallbackQuery):
            return True
        raise AssertionError(f"unexpected Telegram method: {method!r}")

    async def stream_content(self, *args, **kwargs):
        yield b""


def message_update(bot: Bot, *, update_id: int, sender_id: int) -> Update:
    return Update.model_validate(
        {
            "update_id": update_id,
            "message": {
                "message_id": update_id,
                "date": NOW,
                "chat": {"id": sender_id, "type": "private"},
                "from": {"id": sender_id, "is_bot": False, "first_name": "مشتری"},
                "document": {
                    "file_id": f"file-{update_id}",
                    "file_unique_id": f"unique-{update_id}",
                    "file_name": f"file-{update_id}.pdf",
                },
            },
        },
        context={"bot": bot},
    )


def pre_checkout_update(bot: Bot, *, update_id: int, sender_id: int) -> Update:
    return Update.model_validate(
        {
            "update_id": update_id,
            "pre_checkout_query": {
                "id": f"precheckout-{update_id}",
                "from": {
                    "id": sender_id,
                    "is_bot": False,
                    "first_name": "مشتری",
                },
                "currency": "XTR",
                "total_amount": 425,
                "invoice_payload": f"payload-{update_id}",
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
async def test_stalled_file_transfer_does_not_block_new_updates_or_synchronous_pre_checkout():
    from bot.poller import UpdatePoller

    session = PollingTelegramSession()
    bot = Bot(token="810000:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", session=session)
    session.updates = [message_update(bot, update_id=201, sender_id=840201)]
    backend = StallingBackend()
    poller = UpdatePoller(bot, backend)

    await poller.poll_once()
    await asyncio.wait_for(backend.started_201.wait(), timeout=2)
    await wait_for(lambda: poller.next_offset() == 201)

    session.updates.extend(
        [
            message_update(bot, update_id=202, sender_id=840202),
            pre_checkout_update(bot, update_id=203, sender_id=840201),
        ]
    )
    await poller.poll_once()

    await wait_for(
        lambda: any(call[1] == 202 for call in backend.calls)
        and any(call[1] == 203 and call[2] == "pre_checkout_query" for call in backend.calls)
    )
    await wait_for(lambda: len(session.precheckout_answers) == 1)

    assert session.precheckout_answers == [("precheckout-203", True, None)]
    assert all(offset is None or offset <= 201 for offset in session.offsets)
    assert not backend.release_201.is_set()

    backend.release_201.set()
    await wait_for(lambda: poller.next_offset() == 204)
    await poller.poll_once()
    assert session.offsets[-1] == 204
