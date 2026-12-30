import datetime

import pytest
from aiogram import Bot
from aiogram.client.session.base import BaseSession
from aiogram.methods import AnswerPreCheckoutQuery
from aiogram.types import Chat, Message, PreCheckoutQuery

NOW = datetime.datetime(2026, 12, 30, 10, 0, tzinfo=datetime.UTC)


class RecordingTelegramSession(BaseSession):
    def __init__(self) -> None:
        super().__init__()
        self.answers: list[AnswerPreCheckoutQuery] = []

    async def close(self) -> None:
        pass

    async def make_request(self, bot, method, timeout=None):
        if isinstance(method, AnswerPreCheckoutQuery):
            self.answers.append(method)
            return True
        if isinstance(method, Message):
            return method
        raise AssertionError(f"unexpected Telegram method: {method!r}")

    async def stream_content(self, *args, **kwargs):
        yield b""


class DecisionBackend:
    def __init__(self, decision) -> None:
        self.decision = decision

    async def acknowledge(
        self,
        sender_id,
        kind,
        text,
        evidence=None,
        update_id=None,
        retry_key=None,
    ):
        return self.decision


def pre_checkout_query(bot: Bot, *, query_id: str) -> PreCheckoutQuery:
    return PreCheckoutQuery.model_validate(
        {
            "id": query_id,
            "from": {"id": 960801, "is_bot": False, "first_name": "مشتری"},
            "currency": "XTR",
            "total_amount": 325,
            "invoice_payload": "payload-325",
        },
        context={"bot": bot},
    )


@pytest.mark.asyncio
async def test_pre_checkout_approves_only_an_explicit_true_ok_response():
    from bot.handlers import handle_pre_checkout_query

    session = RecordingTelegramSession()
    bot = Bot(token="960000:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", session=session)
    cases = [
        ({"ok": True}, True),
        ({"ok": False}, False),
        ({"detail": "Unauthorized"}, False),
        ({}, False),
        ({"ok": "false"}, False),
    ]

    for index, (decision, expected_ok) in enumerate(cases):
        await handle_pre_checkout_query(
            pre_checkout_query(bot, query_id=f"precheckout-bug-{index}"),
            DecisionBackend(decision),
            update_id=960810 + index,
        )
        answer = session.answers[-1]
        assert answer.pre_checkout_query_id == f"precheckout-bug-{index}"
        assert answer.ok is expected_ok, decision
        assert (answer.error_message is None) is expected_ok, decision
