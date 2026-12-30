import asyncio
import datetime

import pytest
from aiogram import Bot
from aiogram.client.session.base import BaseSession
from aiogram.methods import AnswerPreCheckoutQuery
from aiogram.types import PreCheckoutQuery

NOW = datetime.datetime(2026, 12, 30, 10, 0, tzinfo=datetime.UTC)


class RecordingTelegramSession(BaseSession):
    def __init__(self, *, fail_answer: bool = False) -> None:
        super().__init__()
        self.answers: list[dict] = []
        self.fail_answer = fail_answer

    async def close(self) -> None:
        pass

    async def make_request(self, bot, method, timeout=None):
        if isinstance(method, AnswerPreCheckoutQuery):
            if self.fail_answer:
                raise RuntimeError("telegram answer failed")
            self.answers.append(
                {
                    "pre_checkout_query_id": method.pre_checkout_query_id,
                    "ok": method.ok,
                    "error_message": method.error_message,
                }
            )
            return True
        raise AssertionError(f"unexpected Telegram method: {method!r}")

    async def stream_content(self, *args, **kwargs):
        yield b""


class OutcomeBackend:
    def __init__(self, decision=None, *, stall: bool = False) -> None:
        self.decision = {"ok": True} if decision is None else decision
        self.stall = stall
        self.calls: list[tuple] = []
        self.outcomes: list[tuple] = []
        self.started = asyncio.Event()
        self.release = asyncio.Event()

    async def acknowledge(
        self,
        sender_id,
        kind,
        text,
        evidence=None,
        update_id=None,
        retry_key=None,
    ):
        self.calls.append(
            (sender_id, kind, text, evidence, update_id, retry_key)
        )
        if self.stall:
            self.started.set()
            await self.release.wait()
        return self.decision

    async def report_pre_checkout_outcome(
        self, sender_id, outcome, evidence, update_id=None
    ):
        self.outcomes.append((sender_id, outcome, evidence, update_id))
        return {"ok": True}


def pre_checkout_query(bot: Bot, *, sender_id: int, query_id: str):
    return PreCheckoutQuery.model_validate(
        {
            "id": query_id,
            "from": {"id": sender_id, "is_bot": False, "first_name": "مشتری"},
            "currency": "XTR",
            "total_amount": 325,
            "invoice_payload": "payload-325",
        },
        context={"bot": bot},
    )


@pytest.mark.asyncio
async def test_pre_checkout_delivery_outcomes_distinguish_rejection_approval_and_timeout(
    monkeypatch,
):
    from bot import handlers
    from bot.handlers import handle_pre_checkout_query

    session = RecordingTelegramSession()
    bot = Bot(
        token="960000:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", session=session
    )

    approved = OutcomeBackend({"ok": True})
    await handle_pre_checkout_query(
        pre_checkout_query(bot, sender_id=960821, query_id="pre-ok"),
        approved,
        update_id=9608211,
    )
    assert session.answers[-1] == {
        "pre_checkout_query_id": "pre-ok",
        "ok": True,
        "error_message": None,
    }
    assert len(approved.outcomes) == 1
    sender_id, outcome, evidence, update_id = approved.outcomes[0]
    assert sender_id == 960821
    assert outcome == "delivered"
    assert update_id == 9608211
    assert evidence["invoice_payload"] == "payload-325"
    assert evidence["id"] == "pre-ok"

    rejected = OutcomeBackend({"ok": False, "reason": "invalid_payload"})
    await handle_pre_checkout_query(
        pre_checkout_query(bot, sender_id=960822, query_id="pre-reject"),
        rejected,
        update_id=9608221,
    )
    assert session.answers[-1]["ok"] is False
    assert rejected.outcomes == []

    malformed = OutcomeBackend({"detail": "Unauthorized"})
    await handle_pre_checkout_query(
        pre_checkout_query(bot, sender_id=960823, query_id="pre-detail"),
        malformed,
        update_id=9608231,
    )
    assert session.answers[-1]["ok"] is False
    assert [item[1] for item in malformed.outcomes] == ["unknown"]

    monkeypatch.setattr(handlers, "PRE_CHECKOUT_TIMEOUT", 0.05)
    slow = OutcomeBackend({"ok": True}, stall=True)
    await asyncio.wait_for(
        handle_pre_checkout_query(
            pre_checkout_query(bot, sender_id=960824, query_id="pre-slow"),
            slow,
            update_id=9608241,
        ),
        timeout=1.0,
    )
    assert session.answers[-1]["pre_checkout_query_id"] == "pre-slow"
    assert session.answers[-1]["ok"] is False
    assert session.answers[-1]["error_message"]
    assert [(item[0], item[1], item[3]) for item in slow.outcomes] == [
        (960824, "unknown", 9608241)
    ]
    slow.release.set()

    failing_session = RecordingTelegramSession(fail_answer=True)
    failing_bot = Bot(
        token="960000:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
        session=failing_session,
    )
    approved_undelivered = OutcomeBackend({"ok": True})
    with pytest.raises(handlers.DeliveryError):
        await handle_pre_checkout_query(
            pre_checkout_query(
                failing_bot, sender_id=960825, query_id="pre-answer-fail"
            ),
            approved_undelivered,
            update_id=9608251,
        )
    assert [item[1] for item in approved_undelivered.outcomes] == ["unknown"]
    assert approved_undelivered.outcomes[0][3] == 9608251
