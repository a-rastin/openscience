import datetime
import os
from datetime import timedelta

import pytest

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "openscience.test_settings")

import django

django.setup()

from django.contrib.auth import get_user_model  # noqa: E402

from access.models import Customer  # noqa: E402
from orders.admin import OrderReviewAdmin  # noqa: E402
from orders.models import Order  # noqa: E402
from orders.services import decline_order  # noqa: E402
from outbox import clock  # noqa: E402
from outbox.dispatch import dispatch_due  # noqa: E402
from outbox.models import OutboxWork, RefundPortion  # noqa: E402
from outbox.refunds import refund_progress  # noqa: E402
from outbox.telegram import TelegramError  # noqa: E402
from outbox.worker import process_outbox_work  # noqa: E402
from payments.models import (  # noqa: E402
    PaymentAttempt,
    PaymentObligation,
    PaymentReceipt,
)
from quotes.models import Quote  # noqa: E402

NOW = datetime.datetime(2027, 1, 1, 13, 0, tzinfo=datetime.UTC)


class RecordingQueue:
    def __init__(self):
        self.items = []

    def enqueue(self, work_id):
        self.items.append(work_id)


class FlakyTelegram:
    def __init__(self, outcomes):
        self.outcomes = list(outcomes)
        self.calls = []
        self.star_transaction_calls = 0

    def refund_stars(self, user_id, telegram_payment_charge_id):
        self.calls.append((user_id, telegram_payment_charge_id))
        outcome = self.outcomes.pop(0) if self.outcomes else True
        if isinstance(outcome, Exception):
            raise outcome
        return outcome

    def get_star_transactions(self):
        self.star_transaction_calls += 1
        return []


def _temporary_error():
    return TelegramError(
        "telegram server error",
        status_code=500,
        reason="telegram_server_error",
    )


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
        reference=f"decline-stars-{suffix}",
        title=f"Stars title {suffix}",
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
        reference=f"attempt-{suffix}",
        amount_due=425,
        credit_applied=0,
        external_amount=425,
        currency="XTR",
        status="settled",
        expires_at=clock.now() + timedelta(minutes=30),
    )
    receipt = PaymentReceipt.objects.create(
        customer=customer,
        obligation=obligation,
        attempt=attempt,
        purpose="deposit",
        currency="XTR",
        amount=425,
        credit_applied=0,
        invoice_payload=f"payload-{suffix}",
        telegram_payment_charge_id=f"charge-{suffix}",
        evidence={},
    )
    decline_order(
        order.pk,
        reviewed_version=1,
        actor=manager,
        correlation_key=f"decline-stars-{suffix}",
    )
    work = OutboxWork.objects.get(
        work_type="refund", payload__order_reference=order.reference
    )
    OutboxWork.objects.filter(pk=work.pk).update(next_retry_at=NOW)
    work.refresh_from_db()
    return order, obligation, receipt, work


@pytest.mark.django_db
def test_confirmed_transient_refund_failure_stays_pending_and_retries_after_queue_loss():
    order, obligation, receipt, work = _declined_receipt_work("980602")
    telegram = FlakyTelegram([_temporary_error(), True])

    first = process_outbox_work(work.pk, telegram=telegram, now=NOW)

    assert telegram.calls == [(980602, "charge-980602")]
    assert first.status == "pending"
    assert first.attempt_count == 1
    assert first.next_retry_at == NOW + timedelta(seconds=5)
    assert first.completed_at is None
    assert first.lease_expires_at is None
    assert first.claim_token is None
    portion = RefundPortion.objects.get(work=work)
    assert portion.status == "pending"
    assert portion.evidence == {
        "state": "pending_retry",
        "reason": "telegram_server_error",
    }
    progress = refund_progress(order.reference)
    assert progress["complete"] is False
    assert progress["completed"] == 0
    assert progress["remaining"] == 425
    obligation.refresh_from_db()
    assert obligation.status == "paid"

    first_due = first.next_retry_at
    OutboxWork.objects.exclude(pk=work.pk).update(completed_at=NOW)
    queue = RecordingQueue()
    assert dispatch_due(queue, now=first_due, lease_seconds=60) == [work.pk]
    assert queue.items == [work.pk]
    # The queue loses the first job. A later dispatch retries after the lease.
    queue.items.clear()
    assert (
        dispatch_due(
            queue,
            now=first_due + timedelta(seconds=59),
            lease_seconds=60,
        )
        == []
    )
    assert (
        dispatch_due(
            queue,
            now=first_due + timedelta(seconds=60),
            lease_seconds=60,
        )
        == [work.pk]
    )
    assert queue.items == [work.pk]

    second = process_outbox_work(
        work.pk,
        telegram=telegram,
        now=first_due + timedelta(seconds=60),
    )

    assert telegram.calls == [
        (980602, "charge-980602"),
        (980602, "charge-980602"),
    ]
    assert telegram.star_transaction_calls == 0
    assert second.status == "completed"
    assert second.attempt_count == 2
    portion.refresh_from_db()
    assert portion.status == "completed"
    assert portion.evidence["confirmation"]["method"] == "refund_star_payment"
    obligation.refresh_from_db()
    assert obligation.status == "refunded"


@pytest.mark.django_db
def test_exhausted_refund_retries_stay_pending_and_show_attempts_to_manager():
    order, obligation, _receipt, work = _declined_receipt_work("980603")
    telegram = FlakyTelegram([_temporary_error() for _ in range(3)])
    current = NOW
    for attempt in range(1, 4):
        result = process_outbox_work(
            work.pk, telegram=telegram, now=current
        )
        assert result.attempt_count == attempt
        if attempt < 3:
            assert result.status == "pending"
            assert result.next_retry_at > current
            current = result.next_retry_at
        else:
            assert result.status == "exhausted"
            assert result.failure_reason == "telegram_server_error"
            assert result.completed_at is None

    assert len(telegram.calls) == 3
    portion = RefundPortion.objects.get(work=work)
    assert portion.status == "pending"
    assert portion.evidence == {
        "state": "pending_retry",
        "reason": "telegram_server_error",
    }
    progress = refund_progress(order.reference)
    assert progress["complete"] is False
    assert progress["remaining"] == 425
    obligation.refresh_from_db()
    assert obligation.status == "paid"
    rendered = str(
        OrderReviewAdmin(Order, None).refund_progress(
            Order.objects.get(pk=order.pk)
        )
    )
    assert "exhausted" in rendered
    assert "3" in rendered
    assert "telegram_server_error" in rendered
    assert "pending" in rendered
