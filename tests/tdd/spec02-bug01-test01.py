import datetime

import pytest

from outbox.models import OutboxWork, RefundPortion
from outbox.worker import process_outbox_work

NOW = datetime.datetime(2027, 1, 1, 13, 0, tzinfo=datetime.UTC)


class InspectingTelegram:
    def __init__(self, work_id: int, portion_key: str) -> None:
        self.work_id = work_id
        self.portion_key = portion_key
        self.calls: list[tuple[int, str]] = []
        self.status_during_call: str | None = None

    def refund_stars(self, user_id: int, telegram_payment_charge_id: str):
        portion = RefundPortion.objects.get(
            work_id=self.work_id, portion_key=self.portion_key
        )
        self.status_during_call = portion.status
        self.calls.append((user_id, telegram_payment_charge_id))
        return True


@pytest.mark.django_db
def test_refund_portion_is_durable_in_flight_before_telegram_call():
    work = OutboxWork.objects.create(
        work_type="refund",
        effect_key="refund:840801",
        target_version=1,
        payload={
            "telegram_id": 840801,
            "telegram_payment_charge_id": "charge-840801",
        },
    )
    telegram = InspectingTelegram(work.id, "charge-840801")

    result = process_outbox_work(work.id, telegram=telegram, now=NOW)

    assert telegram.calls == [(840801, "charge-840801")]
    assert telegram.status_during_call == "in_flight"
    portion = RefundPortion.objects.get(work=work)
    assert portion.status == "completed"
    assert result.status == "completed"
