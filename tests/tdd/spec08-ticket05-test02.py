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
LATER = NOW + timedelta(seconds=61)


def _setup_declined_order(suffix):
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
        reference=f"decline-wallet-atomic-{suffix}",
        title=f"Title {suffix}",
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
        credit_applied=425,
        external_amount=0,
        currency="XTR",
        status="settled",
        expires_at=clock.now() + timedelta(minutes=30),
    )
    grants = []
    for index, (amount, scope) in enumerate(
        [(100, ["thesis"]), (325, [])], start=1
    ):
        grant = WalletGrant.objects.create(
            customer=customer,
            source_reference=f"discount:{suffix}:{index}",
            amount=amount,
            offering_scope=scope,
        )
        WalletLedgerEntry.objects.create(
            customer=customer, grant=grant, amount=amount
        )
        allocation = WalletAllocation.objects.create(
            grant=grant,
            attempt_reference=attempt.reference,
            amount=amount,
            status="spent",
        )
        WalletLedgerEntry.objects.create(
            customer=customer,
            grant=grant,
            allocation=allocation,
            amount=-amount,
        )
        grants.append((grant, allocation))
    decline_order(
        order.pk,
        reviewed_version=1,
        actor=manager,
        correlation_key=f"decline-wallet-atomic-{suffix}",
    )
    work = OutboxWork.objects.get(
        work_type="refund", payload__order_reference=order.reference
    )
    OutboxWork.objects.filter(pk=work.pk).update(next_retry_at=NOW)
    return manager, customer, order, obligation, grants, work


@pytest.mark.django_db
def test_wallet_restoration_and_completion_evidence_roll_back_together_then_retry_once(
    monkeypatch,
):
    _manager, customer, order, obligation, grants, work = (
        _setup_declined_order("980502")
    )
    original_entries = list(
        WalletLedgerEntry.objects.filter(customer=customer)
        .order_by("id")
        .values_list("id", "grant_id", "allocation_id", "amount")
    )
    failed = {"once": False}
    original_save = RefundPortion.save

    def fail_completion_evidence(self, *args, **kwargs):
        evidence = self.evidence if isinstance(self.evidence, dict) else {}
        if (
            not failed["once"]
            and self.status == "completed"
            and evidence.get("source") == "wallet_allocation"
        ):
            failed["once"] = True
            raise RuntimeError("evidence write failed")
        return original_save(self, *args, **kwargs)

    monkeypatch.setattr(RefundPortion, "save", fail_completion_evidence)
    with pytest.raises(RuntimeError, match="evidence write failed"):
        process_outbox_work(work.pk, now=NOW)

    assert failed["once"] is True
    assert list(
        WalletLedgerEntry.objects.filter(customer=customer)
        .order_by("id")
        .values_list("id", "grant_id", "allocation_id", "amount")
    ) == original_entries
    assert wallet_balance(customer) == WalletBalance(available=0, allocated=0)
    work.refresh_from_db()
    assert work.status == "pending"
    assert work.completed_at is None
    assert work.claim_token is None
    assert work.lease_expires_at is None
    assert set(
        RefundPortion.objects.filter(work=work).values_list("status", flat=True)
    ) == {"pending"}

    monkeypatch.undo()
    recovered = process_outbox_work(work.pk, now=NOW)
    assert recovered.status == "completed"
    assert wallet_balance(customer) == WalletBalance(
        available=425, allocated=0
    )
    reversals = list(
        WalletLedgerEntry.objects.filter(
            customer=customer, allocation__isnull=False, amount__gt=0
        )
        .order_by("id")
        .values_list("grant_id", "allocation_id", "amount")
    )
    assert reversals == [
        (grants[0][0].pk, grants[0][1].pk, 100),
        (grants[1][0].pk, grants[1][1].pk, 325),
    ]
    portions = list(
        RefundPortion.objects.filter(work=work).order_by("id")
    )
    assert all(portion.status == "completed" for portion in portions)
    ledger_ids = {
        entry.pk
        for entry in WalletLedgerEntry.objects.filter(
            customer=customer, allocation__isnull=False, amount__gt=0
        )
    }
    assert {
        portion.evidence["ledger_entry_id"] for portion in portions
    } == ledger_ids
    obligation.refresh_from_db()
    assert obligation.status == "refunded"

    replay = process_outbox_work(work.pk, now=LATER)
    assert replay.status == "completed"
    assert (
        WalletLedgerEntry.objects.filter(customer=customer).count()
        == len(original_entries) + 2
    )
    assert wallet_balance(customer) == WalletBalance(
        available=425, allocated=0
    )
