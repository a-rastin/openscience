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
from wallet.services import WalletBalance, wallet_balance  # noqa: E402

NOW = datetime.datetime(2027, 1, 1, 13, 0, tzinfo=datetime.UTC)


class TimeoutAfterApplyTelegram:
    def __init__(self, transactions=None):
        self.refund_calls = []
        self.verification_calls = 0
        self.transactions = list(transactions or [])
        self.applied_charge_id = None

    def refund_stars(self, user_id, telegram_payment_charge_id):
        self.refund_calls.append((user_id, telegram_payment_charge_id))
        self.applied_charge_id = telegram_payment_charge_id
        raise TelegramError(
            "telegram outcome uncertain",
            ambiguous=True,
            reason="telegram_outcome_uncertain",
        )

    def get_star_transactions(self):
        self.verification_calls += 1
        return list(self.transactions)


@pytest.mark.django_db
def test_mixed_deposit_timeout_shows_restored_credit_and_pending_external_verification():
    manager = get_user_model().objects.create_user(
        username="manager-980604",
        password="unused-password",
        is_staff=True,
        is_superuser=True,
    )
    customer = Customer.objects.create(
        telegram_id=980604, display_name="Customer 980604"
    )
    order = Order.objects.create(
        customer=customer,
        reference="decline-mixed-timeout-980604",
        title="Mixed timeout title",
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
        reference="attempt-mixed-timeout-980604",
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
        invoice_payload="payload-mixed-timeout-980604",
        telegram_payment_charge_id="charge-mixed-timeout-980604",
        evidence={},
    )
    grant = WalletGrant.objects.create(
        customer=customer,
        source_reference="discount:mixed-timeout-980604",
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
        correlation_key="decline-mixed-timeout-980604",
    )
    work = OutboxWork.objects.get(
        work_type="refund", payload__order_reference=order.reference
    )
    OutboxWork.objects.filter(pk=work.pk).update(next_retry_at=NOW)
    work.refresh_from_db()
    telegram = TimeoutAfterApplyTelegram()

    result = process_outbox_work(work.pk, telegram=telegram, now=NOW)

    assert telegram.refund_calls == [
        (980604, "charge-mixed-timeout-980604")
    ]
    assert result.status == "uncertain"
    assert result.attempt_count == 1
    assert result.completed_at is None
    assert result.lease_expires_at is None
    assert result.claim_token is None
    portions = list(
        RefundPortion.objects.filter(work=work).order_by("id")
    )
    wallet_portion = next(
        portion
        for portion in portions
        if portion.wallet_allocation_id == allocation.pk
    )
    external_portion = next(
        portion for portion in portions if portion.payment_receipt_id
    )
    assert wallet_portion.status == "completed"
    reversal = WalletLedgerEntry.objects.get(
        customer=customer, allocation=allocation, amount__gt=0
    )
    assert wallet_portion.evidence["ledger_entry_id"] == reversal.pk
    assert external_portion.status == "uncertain"
    assert external_portion.evidence == {
        "state": "uncertain",
        "reason": "telegram_outcome_uncertain",
    }
    assert wallet_balance(customer) == WalletBalance(
        available=100, allocated=0
    )
    obligation.refresh_from_db()
    assert obligation.status == "paid"
    order.refresh_from_db()
    assert order.state == "declined"

    progress = refund_progress(order.reference)
    assert progress["complete"] is False
    assert progress["completed"] == 100
    assert progress["remaining"] == 325
    detail = order_detail(customer, order.reference)
    assert "بازپرداخت: در انتظار" in detail["message"]
    assert "325" in detail["message"]
    manager_display = str(
        OutboxWorkAdmin(OutboxWork, None).refund_progress_display(work)
    )
    assert "restored" in manager_display
    assert "pending verification" in manager_display
    assert "100" in manager_display
    assert "325" in manager_display
    assert f"ledger_entry_id={reversal.pk}" in manager_display
    order_display = str(
        OrderReviewAdmin(Order, None).refund_progress(
            Order.objects.get(pk=order.pk)
        )
    )
    assert "pending verification" in order_display
    assert "100" in order_display
    assert "325" in order_display

    replay = process_outbox_work(
        work.pk, telegram=telegram, now=NOW + timedelta(seconds=60)
    )

    assert telegram.verification_calls == 1
    assert telegram.refund_calls == [
        (980604, "charge-mixed-timeout-980604")
    ]
    assert replay.status == "uncertain"
    assert replay.completed_at is None
    assert wallet_balance(customer) == WalletBalance(
        available=100, allocated=0
    )
    external_portion.refresh_from_db()
    assert external_portion.status == "uncertain"
    assert RefundPortion.objects.filter(work=work).count() == 2
    assert (
        WalletLedgerEntry.objects.filter(
            customer=customer, allocation=allocation, amount__gt=0
        ).count()
        == 1
    )
