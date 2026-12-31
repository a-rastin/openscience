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
from outbox.dispatch import dispatch_due  # noqa: E402
from outbox.models import OutboxWork, RefundPortion  # noqa: E402
from outbox.worker import claim_work, process_outbox_work  # noqa: E402
from payments.models import (  # noqa: E402
    PaymentAttempt,
    PaymentObligation,
    PaymentReceipt,
)
from quotes.models import Quote  # noqa: E402
from wallet.models import (  # noqa: E402
    WalletAllocation,
    WalletGrant,
    WalletLedgerEntry,
)

NOW = datetime.datetime(2027, 1, 1, 13, 0, tzinfo=datetime.UTC)


class RecordingQueue:
    def __init__(self):
        self.items = []

    def enqueue(self, work_id):
        self.items.append(work_id)


class TimeoutThenAppliedTelegram:
    def __init__(self, transactions=None):
        self.transactions = list(transactions or [])
        self.refund_calls = []
        self.verification_calls = 0

    def refund_stars(self, user_id, telegram_payment_charge_id):
        self.refund_calls.append((user_id, telegram_payment_charge_id))
        from outbox.telegram import TelegramError

        raise TelegramError(
            "telegram outcome uncertain",
            ambiguous=True,
            reason="telegram_outcome_uncertain",
        )

    def get_star_transactions(self):
        self.verification_calls += 1
        return list(self.transactions)


class InconclusiveTelegram:
    def __init__(self):
        self.refund_calls = []
        self.verification_calls = 0

    def refund_stars(self, user_id, telegram_payment_charge_id):
        self.refund_calls.append((user_id, telegram_payment_charge_id))
        from outbox.telegram import TelegramError

        raise TelegramError(
            "telegram outcome uncertain",
            ambiguous=True,
            reason="telegram_outcome_uncertain",
        )

    def get_star_transactions(self):
        self.verification_calls += 1
        return []


def _declined_mixed_work(suffix):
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
        reference=f"decline-scheduled-{suffix}",
        title=f"Scheduled title {suffix}",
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
        reference=f"attempt-scheduled-{suffix}",
        amount_due=425,
        credit_applied=100,
        external_amount=325,
        currency="XTR",
        status="settled",
        expires_at=clock.now() + timedelta(minutes=30),
    )
    charge_id = f"charge-scheduled-{suffix}"
    PaymentReceipt.objects.create(
        customer=customer,
        obligation=obligation,
        attempt=attempt,
        purpose="deposit",
        currency="XTR",
        amount=325,
        credit_applied=100,
        invoice_payload=f"payload-scheduled-{suffix}",
        telegram_payment_charge_id=charge_id,
        evidence={},
    )
    grant = WalletGrant.objects.create(
        customer=customer,
        source_reference=f"discount:scheduled-{suffix}",
        amount=100,
        offering_scope=["thesis"],
    )
    WalletLedgerEntry.objects.create(customer=customer, grant=grant, amount=100)
    allocation = WalletAllocation.objects.create(
        grant=grant,
        attempt_reference=attempt.reference,
        amount=100,
        status="spent",
    )
    WalletLedgerEntry.objects.create(
        customer=customer,
        grant=grant,
        allocation=allocation,
        amount=-100,
    )
    decline_order(
        order.pk,
        reviewed_version=1,
        actor=manager,
        correlation_key=f"decline-scheduled-{suffix}",
    )
    work = OutboxWork.objects.get(
        work_type="refund", payload__order_reference=order.reference
    )
    OutboxWork.objects.filter(pk=work.pk).update(next_retry_at=NOW)
    work.refresh_from_db()
    return customer, order, obligation, charge_id, allocation, work


@pytest.mark.django_db
def test_uncertain_refund_verification_is_scheduled_through_production_dispatcher():
    customer, order, obligation, charge_id, _allocation, work = (
        _declined_mixed_work("980701")
    )
    OutboxWork.objects.exclude(pk=work.pk).update(completed_at=NOW)
    telegram = TimeoutThenAppliedTelegram(
        transactions=[
            {
                "id": charge_id,
                "amount": 325,
                "date": 1798722000,
                "source": {"type": "user"},
            },
            {
                "id": charge_id,
                "amount": -325,
                "date": 1798722060,
                "receiver": {"type": "user"},
            },
        ]
    )

    first = process_outbox_work(work.pk, telegram=telegram, now=NOW)
    assert first.status == "uncertain"
    assert first.next_retry_at == NOW + timedelta(seconds=5)

    queue = RecordingQueue()
    assert dispatch_due(queue, now=NOW, lease_seconds=60) == []
    assert dispatch_due(
        queue, now=NOW + timedelta(seconds=4), lease_seconds=60
    ) == []
    assert queue.items == []
    assert dispatch_due(
        queue, now=NOW + timedelta(seconds=5), lease_seconds=60
    ) == [work.pk]
    assert queue.items == [work.pk]

    completed = process_outbox_work(
        work.pk, telegram=telegram, now=NOW + timedelta(seconds=5)
    )

    assert telegram.verification_calls == 1
    assert telegram.refund_calls == [(980701, charge_id)]
    assert completed.status == "completed"
    assert completed.completed_at == NOW + timedelta(seconds=5)
    assert completed.lease_expires_at is None
    assert completed.claim_token is None
    external = RefundPortion.objects.get(
        work=work, payment_receipt__isnull=False
    )
    assert external.status == "completed"
    assert external.evidence["confirmation"]["method"] == "get_star_transactions"
    obligation.refresh_from_db()
    assert obligation.status == "refunded"


@pytest.mark.django_db
def test_inconclusive_verification_backs_off_independently_and_leases_claim():
    _customer, _order, _obligation, _charge_id, _allocation, work = (
        _declined_mixed_work("980702")
    )
    OutboxWork.objects.exclude(pk=work.pk).update(completed_at=NOW)
    telegram = InconclusiveTelegram()
    first = process_outbox_work(work.pk, telegram=telegram, now=NOW)
    assert first.status == "uncertain"

    due = first.next_retry_at
    assert due == NOW + timedelta(seconds=5)
    token, claimed = claim_work(work.pk, now=due)
    assert token is not None
    assert claimed.status == "uncertain"

    competing_token, competing = claim_work(work.pk, now=due)
    assert competing_token is None
    assert competing.status == "uncertain"

    run_at = due + timedelta(seconds=60)
    result = process_outbox_work(work.pk, telegram=telegram, now=run_at)

    assert telegram.verification_calls == 1
    assert telegram.refund_calls == [(980702, "charge-scheduled-980702")]
    assert result.status == "uncertain"
    assert result.attempt_count == 1
    assert result.verification_attempt_count == 1
    assert result.next_retry_at == run_at + timedelta(seconds=10)
    assert result.lease_expires_at is None
    assert result.claim_token is None

    queue = RecordingQueue()
    assert dispatch_due(
        queue, now=run_at + timedelta(seconds=9), lease_seconds=60
    ) == []
    assert dispatch_due(
        queue, now=run_at + timedelta(seconds=10), lease_seconds=60
    ) == [work.pk]
    assert queue.items == [work.pk]
