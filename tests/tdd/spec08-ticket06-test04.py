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
from outbox.refunds import refund_progress  # noqa: E402
from outbox.telegram import TelegramError  # noqa: E402
from outbox.worker import process_outbox_work  # noqa: E402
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


def _uncertain_error():
    return TelegramError(
        "telegram outcome uncertain",
        ambiguous=True,
        reason="telegram_outcome_uncertain",
    )


class ReconciliationTelegram:
    def __init__(self, outcomes=None, transactions=None):
        self.outcomes = list(outcomes or [])
        self.transactions = list(transactions or [])
        self.refund_calls = []
        self.verification_calls = 0

    def refund_stars(self, user_id, telegram_payment_charge_id):
        self.refund_calls.append((user_id, telegram_payment_charge_id))
        outcome = self.outcomes.pop(0) if self.outcomes else True
        if isinstance(outcome, Exception):
            raise outcome
        return outcome

    def get_star_transactions(self):
        self.verification_calls += 1
        return list(self.transactions)


def _make_declined_work(suffix, *, wallet_credit):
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
        reference=f"decline-reconcile-{suffix}",
        title=f"Reconcile title {suffix}",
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
    external_amount = 425 - wallet_credit
    attempt = PaymentAttempt.objects.create(
        customer=customer,
        purpose="deposit",
        obligation=obligation,
        reference=f"attempt-reconcile-{suffix}",
        amount_due=425,
        credit_applied=wallet_credit,
        external_amount=external_amount,
        currency="XTR",
        status="settled",
        expires_at=clock.now() + timedelta(minutes=30),
    )
    charge_id = f"charge-reconcile-{suffix}"
    PaymentReceipt.objects.create(
        customer=customer,
        obligation=obligation,
        attempt=attempt,
        purpose="deposit",
        currency="XTR",
        amount=external_amount,
        credit_applied=wallet_credit,
        invoice_payload=f"payload-reconcile-{suffix}",
        telegram_payment_charge_id=charge_id,
        evidence={},
    )
    allocation = None
    if wallet_credit:
        grant = WalletGrant.objects.create(
            customer=customer,
            source_reference=f"discount:reconcile-{suffix}",
            amount=wallet_credit,
            offering_scope=["thesis"],
        )
        WalletLedgerEntry.objects.create(
            customer=customer, grant=grant, amount=wallet_credit
        )
        allocation = WalletAllocation.objects.create(
            grant=grant,
            attempt_reference=attempt.reference,
            amount=wallet_credit,
            status="spent",
        )
        WalletLedgerEntry.objects.create(
            customer=customer,
            grant=grant,
            allocation=allocation,
            amount=-wallet_credit,
        )
    decline_order(
        order.pk,
        reviewed_version=1,
        actor=manager,
        correlation_key=f"decline-reconcile-{suffix}",
    )
    work = OutboxWork.objects.get(
        work_type="refund", payload__order_reference=order.reference
    )
    OutboxWork.objects.filter(pk=work.pk).update(next_retry_at=NOW)
    work.refresh_from_db()
    return customer, order, obligation, charge_id, allocation, work


@pytest.mark.django_db
def test_confirmed_refund_reconciliation_completes_the_325_portion_without_resending():
    customer, order, obligation, charge_id, allocation, work = (
        _make_declined_work("980605", wallet_credit=100)
    )
    telegram = ReconciliationTelegram(outcomes=[_uncertain_error()])
    first = process_outbox_work(work.pk, telegram=telegram, now=NOW)
    assert first.status == "uncertain"
    assert telegram.refund_calls == [(980605, charge_id)]

    telegram.transactions = [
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
    result = process_outbox_work(
        work.pk, telegram=telegram, now=NOW + timedelta(seconds=60)
    )

    assert telegram.verification_calls == 1
    assert telegram.refund_calls == [(980605, charge_id)]
    assert result.status == "completed"
    assert result.completed_at == NOW + timedelta(seconds=60)
    external = RefundPortion.objects.get(work=work, payment_receipt__isnull=False)
    assert external.status == "completed"
    assert external.amount == 325
    assert external.evidence == {
        "state": "succeeded",
        "source": "telegram_receipt",
        "telegram_payment_charge_id": charge_id,
        "amount": 325,
        "confirmation": {
            "method": "get_star_transactions",
            "transaction": {
                "id": charge_id,
                "amount": -325,
                "date": 1798722060,
                "receiver": {"type": "user"},
            },
        },
    }
    obligation.refresh_from_db()
    assert obligation.status == "refunded"
    progress = refund_progress(order.reference)
    assert progress["complete"] is True
    assert progress["completed"] == 425
    assert progress["remaining"] == 0
    assert allocation is not None
    assert (
        WalletLedgerEntry.objects.filter(
            customer=customer, allocation=allocation, amount__gt=0
        ).count()
        == 1
    )


@pytest.mark.django_db
def test_verification_that_telegram_did_not_apply_refund_permits_retry():
    _customer, order, obligation, charge_id, _allocation, work = (
        _make_declined_work("980606", wallet_credit=0)
    )
    telegram = ReconciliationTelegram(
        outcomes=[_uncertain_error(), True],
        transactions=[
            {
                "id": charge_id,
                "amount": 425,
                "date": 1798722000,
                "source": {"type": "user"},
            }
        ],
    )
    first = process_outbox_work(work.pk, telegram=telegram, now=NOW)
    assert first.status == "uncertain"
    assert len(telegram.refund_calls) == 1

    result = process_outbox_work(
        work.pk, telegram=telegram, now=NOW + timedelta(seconds=60)
    )

    assert telegram.verification_calls == 1
    assert telegram.refund_calls == [
        (980606, charge_id),
        (980606, charge_id),
    ]
    assert result.status == "completed"
    portion = RefundPortion.objects.get(work=work)
    assert portion.status == "completed"
    assert portion.evidence["confirmation"]["method"] == "refund_star_payment"
    obligation.refresh_from_db()
    assert obligation.status == "refunded"
    assert refund_progress(order.reference)["complete"] is True


@pytest.mark.django_db
def test_unrelated_evidence_cannot_complete_the_refund_portion():
    _customer, order, obligation, charge_id, _allocation, work = (
        _make_declined_work("980607", wallet_credit=0)
    )
    telegram = ReconciliationTelegram(
        outcomes=[_uncertain_error()],
        transactions=[
            {
                "id": "unrelated-charge-980607",
                "amount": -425,
                "date": 1798722060,
                "receiver": {"type": "user"},
            }
        ],
    )
    first = process_outbox_work(work.pk, telegram=telegram, now=NOW)
    assert first.status == "uncertain"

    result = process_outbox_work(
        work.pk, telegram=telegram, now=NOW + timedelta(seconds=60)
    )

    assert telegram.verification_calls == 1
    assert telegram.refund_calls == [(980607, charge_id)]
    assert result.status == "uncertain"
    assert result.completed_at is None
    portion = RefundPortion.objects.get(work=work)
    assert portion.status == "uncertain"
    assert portion.evidence == {
        "state": "uncertain",
        "reason": "telegram_outcome_uncertain",
    }
    obligation.refresh_from_db()
    assert obligation.status == "paid"
    progress = refund_progress(order.reference)
    assert progress["complete"] is False
    assert progress["completed"] == 0
    assert progress["remaining"] == 425
