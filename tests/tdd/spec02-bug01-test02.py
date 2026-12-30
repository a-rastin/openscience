import datetime

import pytest

from outbox.models import OutboxWork, RefundPortion
from outbox.worker import process_outbox_work

NOW = datetime.datetime(2027, 1, 1, 13, 0, tzinfo=datetime.UTC)
EXPIRED = NOW + datetime.timedelta(seconds=61)


class WorkerCrash(BaseException):
    pass


class CrashingTelegram:
    def __init__(self) -> None:
        self.calls: list[tuple[int, str]] = []

    def refund_stars(self, user_id: int, telegram_payment_charge_id: str):
        self.calls.append((user_id, telegram_payment_charge_id))
        raise WorkerCrash()


class ForbiddenTelegram:
    def __init__(self) -> None:
        self.calls = 0

    def refund_stars(self, user_id: int, telegram_payment_charge_id: str):
        self.calls += 1
        raise AssertionError("reconciliation must not call Telegram again")


@pytest.mark.django_db
def test_expired_claim_with_in_flight_refund_enters_reconciliation():
    work = OutboxWork.objects.create(
        work_type="refund",
        effect_key="refund:840802",
        target_version=1,
        payload={
            "telegram_id": 840802,
            "telegram_payment_charge_id": "charge-840802",
        },
    )
    crasher = CrashingTelegram()
    with pytest.raises(WorkerCrash):
        process_outbox_work(work.id, telegram=crasher, now=NOW)

    work.refresh_from_db()
    portion = RefundPortion.objects.get(work=work)
    assert crasher.calls == [(840802, "charge-840802")]
    assert work.status == "pending"
    assert work.completed_at is None
    assert portion.status == "in_flight"

    forbidden = ForbiddenTelegram()
    recovered = process_outbox_work(
        work.id, telegram=forbidden, now=EXPIRED
    )

    assert forbidden.calls == 0
    assert crasher.calls == [(840802, "charge-840802")]
    assert recovered.status == "uncertain"
    assert recovered.outcome == {"state": "uncertain"}
    assert recovered.completed_at is None
    assert recovered.lease_expires_at is None
    assert recovered.claim_token is None
    portion.refresh_from_db()
    assert portion.status == "uncertain"
    assert portion.evidence == {
        "state": "uncertain",
        "reason": "telegram_outcome_uncertain",
    }
