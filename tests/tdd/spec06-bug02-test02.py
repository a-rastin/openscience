import datetime
import os

import pytest

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "openscience.test_settings")

import django  # noqa: E402

django.setup()

from access.models import Customer  # noqa: E402
from orders.models import Order  # noqa: E402
from payments.models import (  # noqa: E402
    PaymentAttempt,
    PaymentObligation,
    PaymentReconciliationCase,
)
from payments.services import (  # noqa: E402
    handle_precheckout,
    record_precheckout_outcome,
)
from quotes.models import Quote  # noqa: E402


def make_attempt(telegram_id, *, approved=False):
    customer = Customer.objects.create(
        telegram_id=telegram_id, display_name=f"مشتری {telegram_id}"
    )
    order = Order.objects.create(
        customer=customer,
        reference=f"opaque-order-{telegram_id}",
        title="پروپوزال",
        researcher_name="پژوهشگر",
        offering="thesis_proposal",
        state="awaiting_deposit",
        intake_completed=True,
    )
    quote = Quote.objects.create(
        order=order, option="rush", total=850, duration=3
    )
    obligation = PaymentObligation.objects.create(
        quote=quote, kind="deposit", amount=425, status="unpaid"
    )
    attempt = PaymentAttempt.objects.create(
        customer=customer,
        purpose="deposit",
        obligation=obligation,
        reference=f"attempt-{telegram_id}",
        invoice_payload=f"payload-{telegram_id}",
        amount_due=425,
        credit_applied=0,
        external_amount=325,
        currency="XTR",
        expires_at=datetime.datetime.now(datetime.UTC)
        + datetime.timedelta(minutes=30),
    )
    if approved:
        decision = handle_precheckout(
            customer,
            {
                "id": f"pre-{telegram_id}",
                "currency": "XTR",
                "total_amount": 325,
                "invoice_payload": attempt.invoice_payload,
            },
        )
        assert decision == {"ok": True}
        attempt.refresh_from_db()
    return customer, attempt


@pytest.mark.django_db
def test_precheckout_rejection_and_delivery_outcomes_are_durable_and_distinct(
    monkeypatch,
):
    from payments import services

    fixed_now = datetime.datetime(2026, 12, 30, 10, 0, tzinfo=datetime.UTC)
    monkeypatch.setattr(services, "clock_now", lambda: fixed_now)

    rejected_customer, rejected_attempt = make_attempt(960861)
    rejected = handle_precheckout(
        rejected_customer,
        {
            "id": "pre-rejected",
            "currency": "USD",
            "total_amount": 325,
            "invoice_payload": rejected_attempt.invoice_payload,
        },
    )
    assert rejected["ok"] is False
    record_precheckout_outcome(
        rejected_customer,
        {
            "outcome": "unknown",
            "invoice_payload": rejected_attempt.invoice_payload,
            "id": "pre-rejected",
            "telegram_update_id": 9608611,
        },
    )
    rejected_attempt.refresh_from_db()
    assert rejected_attempt.status == "active"
    assert rejected_attempt.approved_at is None
    assert rejected_attempt.approval_delivery == ""
    assert PaymentReconciliationCase.objects.count() == 0

    delivered_customer, delivered_attempt = make_attempt(960862, approved=True)
    assert delivered_attempt.status == "active"
    assert delivered_attempt.approval_delivery == "pending"
    record_precheckout_outcome(
        delivered_customer,
        {
            "outcome": "delivered",
            "invoice_payload": delivered_attempt.invoice_payload,
            "id": "pre-960862",
            "telegram_update_id": 9608621,
        },
    )
    delivered_attempt.refresh_from_db()
    assert delivered_attempt.status == "active"
    assert delivered_attempt.approval_delivery == "delivered"
    assert PaymentReconciliationCase.objects.count() == 0

    unknown_customer, unknown_attempt = make_attempt(960863, approved=True)
    record_precheckout_outcome(
        unknown_customer,
        {
            "outcome": "unknown",
            "invoice_payload": unknown_attempt.invoice_payload,
            "id": "pre-960863",
            "telegram_update_id": 9608631,
        },
    )
    record_precheckout_outcome(
        unknown_customer,
        {
            "outcome": "unknown",
            "invoice_payload": unknown_attempt.invoice_payload,
            "id": "pre-960863",
            "telegram_update_id": 9608631,
        },
    )
    unknown_attempt.refresh_from_db()
    assert unknown_attempt.status == "pending"
    assert unknown_attempt.approval_delivery == "unknown"
    cases = list(PaymentReconciliationCase.objects.all())
    assert len(cases) == 1
    assert cases[0].kind == "attempt_uncertain"
    assert cases[0].reason == "approval_delivery_unknown"
    assert cases[0].status == "pending"
    assert cases[0].attempt_id == unknown_attempt.pk
    assert cases[0].invoice_payload == unknown_attempt.invoice_payload
    assert cases[0].evidence["query_id"] == "pre-960863"
    assert cases[0].evidence["telegram_update_id"] == 9608631
