import os
from datetime import timedelta

import pytest

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "openscience.test_settings")

import django

django.setup()

from django.contrib.auth import get_user_model  # noqa: E402

from access.models import Customer  # noqa: E402
from audit.models import ManagerAction  # noqa: E402
from orders.models import Order  # noqa: E402
from orders.services import decline_order, edit_order_title  # noqa: E402
from outbox import clock  # noqa: E402
from outbox.models import OutboxWork, RefundPortion  # noqa: E402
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


def _setup_order(suffix):
    manager = get_user_model().objects.create_user(
        username=f"manager-{suffix}",
        password="unused-password",
        is_staff=True,
        is_superuser=True,
    )
    customer = Customer.objects.create(
        telegram_id=int(suffix), display_name=f"مشتری {suffix}"
    )
    order = Order.objects.create(
        customer=customer,
        reference=f"decline-rollback-{suffix}",
        title=f"عنوان نخست {suffix}",
        state="awaiting_review",
        offering="thesis_proposal",
        version=1,
        intake_completed=True,
    )
    quote = Quote.objects.create(
        order=order, option="rush", total=850, duration=3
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
        invoice_payload=f"payload-{suffix}",
        telegram_payment_charge_id=f"charge-{suffix}",
        evidence={},
    )
    grant = WalletGrant.objects.create(
        customer=customer,
        source_reference=f"discount:{suffix}",
        amount=100,
        offering_scope=[],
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
    return manager, customer, order


@pytest.mark.django_db
def test_audit_failure_rolls_back_decline_work_portions_and_order_change(monkeypatch):
    manager, customer, order = _setup_order("980405")
    before = (
        ManagerAction.objects.count(),
        OutboxWork.objects.count(),
        RefundPortion.objects.count(),
    )

    def fail_save(self, *args, **kwargs):
        raise RuntimeError("audit write failed")

    monkeypatch.setattr(ManagerAction, "save", fail_save)
    with pytest.raises(RuntimeError, match="audit write failed"):
        decline_order(
            order.pk,
            reviewed_version=1,
            actor=manager,
            correlation_key="decline-audit-key-980405",
        )
    order.refresh_from_db()
    assert order.state == "awaiting_review"
    assert order.version == 1
    assert (
        ManagerAction.objects.count(),
        OutboxWork.objects.count(),
        RefundPortion.objects.count(),
    ) == before

    monkeypatch.undo()
    updated = edit_order_title(
        customer,
        order.reference,
        1,
        "عنوان ویرایش‌شده ۹۸۰۴۰۵",
        retry_key="decline-edit-after-audit-failure-980405",
    )
    assert updated["order"]["version"] == 2
    order.refresh_from_db()
    assert order.state == "awaiting_review"
    assert order.title == "عنوان ویرایش‌شده ۹۸۰۴۰۵"


@pytest.mark.django_db
def test_work_failure_rolls_back_decline_audit_order_change_and_retry_succeeds(
    monkeypatch,
):
    import orders.services as order_services

    manager, _customer, order = _setup_order("980406")
    before = (
        ManagerAction.objects.count(),
        OutboxWork.objects.count(),
        RefundPortion.objects.count(),
    )

    def fail_obligation(*args, **kwargs):
        raise RuntimeError("work write failed")

    monkeypatch.setattr(order_services, "commit_obligation", fail_obligation)
    with pytest.raises(RuntimeError, match="work write failed"):
        decline_order(
            order.pk,
            reviewed_version=1,
            actor=manager,
            correlation_key="decline-work-key-980406",
        )
    order.refresh_from_db()
    assert order.state == "awaiting_review"
    assert order.version == 1
    assert (
        ManagerAction.objects.count(),
        OutboxWork.objects.count(),
        RefundPortion.objects.count(),
    ) == before

    monkeypatch.undo()
    declined = decline_order(
        order.pk,
        reviewed_version=1,
        actor=manager,
        correlation_key="decline-work-key-980406",
    )
    order.refresh_from_db()
    assert declined.pk == order.pk
    assert order.state == "declined"
    assert order.version == 2
    assert (
        ManagerAction.objects.filter(
            operation="decline_order", target_id=str(order.pk)
        ).count()
        == 1
    )
    assert (
        OutboxWork.objects.filter(
            work_type="refund",
            payload__order_reference=order.reference,
        ).count()
        == 1
    )
    assert (
        RefundPortion.objects.filter(
            work__payload__order_reference=order.reference
        ).count()
        == 2
    )
