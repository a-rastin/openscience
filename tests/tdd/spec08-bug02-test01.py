import datetime
import os
from datetime import timedelta

import pytest

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "openscience.test_settings")

import django

django.setup()

from django.contrib.auth import get_user_model  # noqa: E402

from access.models import Customer  # noqa: E402
from orders.models import Order  # noqa: E402
from orders.services import decline_order  # noqa: E402
from outbox import clock  # noqa: E402
from outbox.models import OutboxWork, RefundPortion  # noqa: E402
from outbox.telegram import TelegramError  # noqa: E402
from outbox.worker import process_outbox_work  # noqa: E402
from payments.models import (  # noqa: E402
    PaymentAttempt,
    PaymentObligation,
    PaymentReceipt,
)
from quotes.models import Quote  # noqa: E402

NOW = datetime.datetime(2027, 1, 1, 13, 0, tzinfo=datetime.UTC)


def _uncertain_error():
    return TelegramError(
        "telegram outcome uncertain",
        ambiguous=True,
        reason="telegram_outcome_uncertain",
    )


class PagedTelegram:
    def __init__(self, transactions, outcomes=None):
        self.transactions = list(transactions)
        self.outcomes = list(outcomes or [])
        self.refund_calls = []
        self.page_calls = []

    def refund_stars(self, user_id, telegram_payment_charge_id):
        self.refund_calls.append((user_id, telegram_payment_charge_id))
        outcome = self.outcomes.pop(0) if self.outcomes else True
        if isinstance(outcome, Exception):
            raise outcome
        return outcome

    def get_star_transactions(self, offset=0, limit=100):
        self.page_calls.append((offset, limit))
        return self.transactions[offset : offset + limit]


class CappedTelegram(PagedTelegram):
    def get_star_transactions(self, offset=0, limit=100):
        self.page_calls.append((offset, limit))
        return self.transactions[:limit]


def _declined_receipt_work(suffix):
    manager = get_user_model().objects.create_user(
        username=f"manager-{suffix}",
        password="unused-password",
        is_staff=True,
        is_superuser=True,
    )
    customer = Customer.objects.create(
        telegram_id=int(suffix), display_name=f"Customer {suffix}"
    )
    order = Order.objects.create(
        customer=customer,
        reference=f"decline-paged-{suffix}",
        title=f"Paged title {suffix}",
        state="awaiting_review",
        offering="thesis",
        version=1,
        intake_completed=True,
    )
    quote = Quote.objects.create(
        order=order, option="standard", total=850, duration=21
    )
    obligation = PaymentObligation.objects.create(
        quote=quote, kind="deposit", amount=425, status="paid"
    )
    attempt = PaymentAttempt.objects.create(
        customer=customer,
        purpose="deposit",
        obligation=obligation,
        reference=f"attempt-paged-{suffix}",
        amount_due=425,
        credit_applied=0,
        external_amount=425,
        currency="XTR",
        status="settled",
        expires_at=clock.now() + timedelta(minutes=30),
    )
    charge_id = f"charge-paged-{suffix}"
    PaymentReceipt.objects.create(
        customer=customer,
        obligation=obligation,
        attempt=attempt,
        purpose="deposit",
        currency="XTR",
        amount=425,
        credit_applied=0,
        invoice_payload=f"payload-paged-{suffix}",
        telegram_payment_charge_id=charge_id,
        evidence={},
    )
    decline_order(
        order.pk,
        reviewed_version=1,
        actor=manager,
        correlation_key=f"decline-paged-{suffix}",
    )
    work = OutboxWork.objects.get(
        work_type="refund", payload__order_reference=order.reference
    )
    OutboxWork.objects.filter(pk=work.pk).update(next_retry_at=NOW)
    work.refresh_from_db()
    return order, obligation, charge_id, work


@pytest.mark.django_db
def test_refund_verification_paginates_until_the_refund_on_a_later_page():
    order, obligation, charge_id, work = _declined_receipt_work("980801")
    original = {
        "id": charge_id,
        "amount": 425,
        "date": 1798722000,
        "source": {"type": "user"},
    }
    filler = [
        {
            "id": f"other-{index}",
            "amount": 1,
            "date": 1798722001 + index,
            "source": {"type": "user"},
        }
        for index in range(99)
    ]
    refund = {
        "id": charge_id,
        "amount": -425,
        "date": 1798723000,
        "receiver": {"type": "user"},
    }
    telegram = PagedTelegram(
        [original, *filler, refund], outcomes=[_uncertain_error()]
    )
    first = process_outbox_work(work.pk, telegram=telegram, now=NOW)
    assert first.status == "uncertain"

    result = process_outbox_work(
        work.pk, telegram=telegram, now=NOW + timedelta(seconds=60)
    )

    assert telegram.page_calls == [(0, 100), (100, 100)]
    assert telegram.refund_calls == [(980801, charge_id)]
    assert result.status == "completed"
    portion = RefundPortion.objects.get(work=work)
    assert portion.status == "completed"
    assert portion.evidence["confirmation"] == {
        "method": "get_star_transactions",
        "transaction": refund,
    }
    obligation.refresh_from_db()
    assert obligation.status == "refunded"


@pytest.mark.django_db
def test_incomplete_transaction_history_keeps_the_refund_uncertain():
    order, obligation, charge_id, work = _declined_receipt_work("980802")
    transactions = [
        {
            "id": charge_id,
            "amount": 425,
            "date": 1798722000,
            "source": {"type": "user"},
        }
    ] + [
        {
            "id": f"other-{index}",
            "amount": 1,
            "date": 1798722001 + index,
            "source": {"type": "user"},
        }
        for index in range(99)
    ]
    telegram = CappedTelegram(transactions, outcomes=[_uncertain_error()])
    first = process_outbox_work(work.pk, telegram=telegram, now=NOW)
    assert first.status == "uncertain"

    result = process_outbox_work(
        work.pk, telegram=telegram, now=NOW + timedelta(seconds=60)
    )

    assert telegram.refund_calls == [(980802, charge_id)]
    assert result.status == "uncertain"
    assert result.completed_at is None
    portion = RefundPortion.objects.get(work=work)
    assert portion.status == "uncertain"
    obligation.refresh_from_db()
    assert obligation.status == "paid"
