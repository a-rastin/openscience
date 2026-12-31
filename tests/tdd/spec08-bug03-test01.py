import datetime

import pytest

from outbox.models import OutboxWork, RefundPortion
from outbox.refunds import record_refund_evidence
from outbox.worker import process_outbox_work

NOW = datetime.datetime(2027, 1, 1, 13, 0, tzinfo=datetime.UTC)


class StaleEvidenceTelegram:
    def __init__(self, work_id: int, portion_key: str) -> None:
        self.work_id = work_id
        self.portion_key = portion_key
        self.calls: list[tuple[int, str]] = []
        self.stale_result = None

    def refund_stars(self, user_id: int, telegram_payment_charge_id: str):
        self.calls.append((user_id, telegram_payment_charge_id))
        self.stale_result = record_refund_evidence(
            self.work_id,
            portion_key=self.portion_key,
            outcome="unsuccessful",
            evidence={"state": "verified_not_refunded"},
        )
        return True


@pytest.mark.django_db
def test_stale_unsuccessful_evidence_cannot_overwrite_an_in_flight_refund():
    charge_id = "charge-980803"
    work = OutboxWork.objects.create(
        work_type="refund",
        effect_key="refund:980803",
        target_version=1,
        payload={
            "telegram_id": 980803,
            "portions": [
                {
                    "portion_key": charge_id,
                    "telegram_payment_charge_id": charge_id,
                    "amount": 425,
                }
            ],
        },
    )
    telegram = StaleEvidenceTelegram(work.id, charge_id)

    result = process_outbox_work(work.id, telegram=telegram, now=NOW)

    assert telegram.calls == [(980803, charge_id)]
    assert telegram.stale_result is not None
    assert result.status == "completed"
    assert result.completed_at == NOW
    assert result.claim_token is None
    assert result.failure_reason == ""
    portion = RefundPortion.objects.get(work=work)
    assert portion.status == "completed"
    assert portion.evidence["state"] == "succeeded"
