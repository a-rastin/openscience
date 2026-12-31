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
from orders.services import decline_order, order_detail  # noqa: E402
from outbox import clock  # noqa: E402
from outbox.admin import OutboxWorkAdmin  # noqa: E402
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


class ControlledTelegram:
    def __init__(self, outcomes):
        self.outcomes = list(outcomes)
        self.calls = []
        self.successful_calls = 0

    def refund_stars(self, user_id, telegram_payment_charge_id):
        self.calls.append((user_id, telegram_payment_charge_id))
        outcome = self.outcomes.pop(0) if self.outcomes else True
        if isinstance(outcome, Exception):
            raise outcome
        self.successful_calls += 1
        return outcome

    def get_star_transactions(self):
        return []


def _setup_mixed(suffix):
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
        reference=f"decline-complete-{suffix}",
        title=f"Complete title {suffix}",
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
    PaymentObligation.objects.create(
        quote=quote, kind="final_payment", amount=425
    )
    attempt = PaymentAttempt.objects.create(
        customer=customer,
        purpose="deposit",
        obligation=obligation,
        reference=f"attempt-complete-{suffix}",
        amount_due=425,
        credit_applied=100,
        external_amount=325,
        currency="XTR",
        status="settled",
        expires_at=clock.now() + timedelta(minutes=30),
    )
    PaymentReceipt.objects.create(
        customer=customer,
        obligation=obligation,
        attempt=attempt,
        purpose="deposit",
        currency="XTR",
        amount=325,
        credit_applied=100,
        invoice_payload=f"payload-complete-{suffix}",
        telegram_payment_charge_id=f"charge-complete-{suffix}",
        evidence={},
    )
    grant = WalletGrant.objects.create(
        customer=customer,
        source_reference=f"discount:complete-{suffix}",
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
        correlation_key=f"decline-complete-{suffix}",
    )
    work = OutboxWork.objects.get(
        work_type="refund", payload__order_reference=order.reference
    )
    OutboxWork.objects.filter(pk=work.pk).update(next_retry_at=NOW)
    work.refresh_from_db()
    return customer, order, obligation, grant, allocation, work


@pytest.mark.django_db
def test_refund_completes_at_exact_total_and_shows_evidence_without_fulfillment():
    customer, order, obligation, _grant, allocation, work = _setup_mixed(
        "980608"
    )
    telegram = ControlledTelegram(
        [
            TelegramError(
                "telegram server error",
                status_code=500,
                reason="telegram_server_error",
            ),
            True,
        ]
    )

    first = process_outbox_work(work.pk, telegram=telegram, now=NOW)
    assert first.status == "pending"
    obligation.refresh_from_db()
    assert obligation.status == "paid"
    progress = refund_progress(order.reference)
    assert progress["complete"] is False
    assert progress["completed"] == 100
    assert progress["remaining"] == 325

    second = process_outbox_work(
        work.pk, telegram=telegram, now=first.next_retry_at
    )

    assert telegram.successful_calls == 1
    assert len(telegram.calls) == 2
    assert second.status == "completed"
    assert second.completed_at == first.next_retry_at
    obligation.refresh_from_db()
    assert obligation.status == "refunded"
    progress = refund_progress(order.reference)
    assert progress["complete"] is True
    assert progress["completed"] == 425
    assert progress["remaining"] == 0
    reversals = WalletLedgerEntry.objects.filter(
        customer=customer, allocation=allocation, amount__gt=0
    )
    assert reversals.count() == 1
    portions = list(RefundPortion.objects.filter(work=work).order_by("id"))
    assert all(portion.status == "completed" for portion in portions)
    assert sum(portion.amount for portion in portions) == 425

    order.refresh_from_db()
    assert order.state == "declined"
    assert order.accepted_at is None
    assert order.due_at is None
    final_payment = PaymentObligation.objects.get(
        quote__order=order, kind="final_payment"
    )
    assert final_payment.status == "unpaid"
    assert not OutboxWork.objects.filter(
        work_type="file_release", payload__order_reference=order.reference
    ).exists()

    manager_order = str(
        OrderReviewAdmin(Order, None).refund_progress(
            Order.objects.get(pk=order.pk)
        )
    )
    manager_work = str(
        OutboxWorkAdmin(OutboxWork, None).refund_progress_display(work)
    )
    for rendered in (manager_order, manager_work):
        assert "425" in rendered
        assert "100" in rendered
        assert "325" in rendered
        assert "restored" in rendered
        assert "confirmed" in rendered
        assert "charge=charge-complete-980608" in rendered
        assert f"ledger_entry_id={reversals.get().pk}" in rendered
    detail = order_detail(customer, order.reference)
    assert "بازپرداخت: تکمیل‌شده" in detail["message"]
    assert "425" in detail["message"]


@pytest.mark.django_db
def test_completed_portions_that_do_not_total_the_deposit_do_not_mark_refunded():
    _customer, order, obligation, _grant, _allocation, work = _setup_mixed(
        "980609"
    )
    RefundPortion.objects.filter(
        work=work, wallet_allocation__isnull=True
    ).update(amount=300)
    telegram = ControlledTelegram([True])

    result = process_outbox_work(work.pk, telegram=telegram, now=NOW)

    assert telegram.successful_calls == 1
    assert result.status == "pending"
    assert result.failure_reason == "refund_total_mismatch"
    assert result.completed_at is None
    obligation.refresh_from_db()
    assert obligation.status == "paid"
    progress = refund_progress(order.reference)
    assert progress["complete"] is False
    assert progress["completed"] == 400
    assert progress["remaining"] == 25
