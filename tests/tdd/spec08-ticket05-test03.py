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


class RecordingTelegram:
    def __init__(self):
        self.calls = []

    def refund_stars(self, user_id, telegram_payment_charge_id):
        self.calls.append((user_id, telegram_payment_charge_id))
        raise TelegramError(
            "telegram server error",
            status_code=500,
            reason="telegram_server_error",
        )


@pytest.mark.django_db
def test_mixed_deposit_wallet_work_restores_only_wallet_and_leaves_external_pending():
    manager = get_user_model().objects.create_user(
        username="manager-980503",
        password="unused-password",
        is_staff=True,
        is_superuser=True,
    )
    customer = Customer.objects.create(
        telegram_id=980503, display_name="Customer 980503"
    )
    order = Order.objects.create(
        customer=customer,
        reference="decline-wallet-mixed-980503",
        title="Mixed title",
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
        reference="attempt-mixed-980503",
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
        invoice_payload="payload-mixed-980503",
        telegram_payment_charge_id="charge-mixed-980503",
        evidence={},
    )
    grant = WalletGrant.objects.create(
        customer=customer,
        source_reference="discount:mixed-980503",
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
        correlation_key="decline-mixed-980503",
    )
    work = OutboxWork.objects.get(
        work_type="refund", payload__order_reference=order.reference
    )
    telegram = RecordingTelegram()

    result = process_outbox_work(work.pk, telegram=telegram, now=NOW)

    assert telegram.calls == [(980503, "charge-mixed-980503")]
    assert result.status == "pending"
    assert result.completed_at is None
    assert result.claim_token is None
    assert result.lease_expires_at is None
    assert result.attempt_count == 1
    portions = {
        portion.wallet_allocation_id: portion
        for portion in RefundPortion.objects.filter(work=work).order_by("id")
    }
    wallet_portion = portions[allocation.pk]
    assert wallet_portion.status == "completed"
    reversal = WalletLedgerEntry.objects.get(
        customer=customer, allocation=allocation, amount__gt=0
    )
    assert wallet_portion.evidence == {
        "state": "succeeded",
        "source": "wallet_allocation",
        "wallet_allocation_id": allocation.pk,
        "grant_id": grant.pk,
        "amount": 100,
        "ledger_entry_id": reversal.pk,
    }
    receipt_portion = portions[None]
    assert receipt_portion.status == "pending"
    assert receipt_portion.evidence == {
        "state": "pending_retry",
        "reason": "telegram_server_error",
    }
    assert wallet_balance(customer) == WalletBalance(
        available=100, allocated=0
    )

    order.refresh_from_db()
    assert order.state == "declined"
    obligation.refresh_from_db()
    assert obligation.status == "paid"
    detail = order_detail(customer, order.reference)
    assert "بازپرداخت: در انتظار" in detail["message"]
    assert "325" in detail["message"]
    progress = refund_progress(order.reference)
    assert progress["complete"] is False
    assert progress["completed"] == 100
    assert progress["remaining"] == 325

    admin_display = OutboxWorkAdmin(OutboxWork, None).refund_progress_display(work)
    rendered = str(admin_display)
    assert "restored" in rendered
    assert "pending" in rendered
    assert "100" in rendered
    assert "325" in rendered
    assert f"ledger_entry_id={reversal.pk}" in rendered
