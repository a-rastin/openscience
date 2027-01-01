import datetime
import os

import pytest

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "openscience.test_settings")

import django

django.setup()

from rest_framework.test import APIRequestFactory  # noqa: E402

from access.models import Customer  # noqa: E402
from access.views import UpdateView  # noqa: E402
from orders.models import DeliverySend, FileReference, Order  # noqa: E402
from outbox import clock  # noqa: E402
from outbox.models import OutboxWork  # noqa: E402
from payments.models import (  # noqa: E402
    PaymentAttempt,
    PaymentEvent,
    PaymentObligation,
    PaymentReceipt,
    PaymentReconciliationCase,
)
from quotes.models import Quote  # noqa: E402
from referrals.models import Invitation, Reward  # noqa: E402
from revisions.models import Revision  # noqa: E402
from wallet.models import (  # noqa: E402
    WalletAllocation,
    WalletGrant,
    WalletLedgerEntry,
    WalletReservation,
)

FIRST_SEND_AT = datetime.datetime(2026, 8, 1, 8, 30, tzinfo=datetime.UTC)
SUBMITTED_AT = datetime.datetime(2026, 10, 1, 12, 0, tzinfo=datetime.UTC)


def make_customer(telegram_id):
    return Customer.objects.create(
        telegram_id=telegram_id, display_name=f"مشتری {telegram_id}"
    )


def make_delivered_order(customer, reference, offering):
    order = Order.objects.create(
        customer=customer,
        reference=reference,
        title="پایان‌نامه",
        researcher_name="پژوهشگر",
        offering=offering,
        state="delivered",
        intake_completed=True,
        version=2,
    )
    quote = Quote.objects.create(
        order=order, option="rush", total=700, duration=3
    )
    PaymentObligation.objects.create(
        quote=quote, kind="deposit", amount=350, status="paid"
    )
    PaymentObligation.objects.create(
        quote=quote, kind="final_payment", amount=350, status="paid"
    )
    archive = FileReference.objects.create(
        order=order,
        reference=f"archive-{reference}",
        purpose="archive",
        available=True,
        version=order.version,
    )
    DeliverySend.objects.create(
        order=order,
        file_reference=archive,
        version=order.version,
        recipient_telegram_id=customer.telegram_id,
        message_id=604,
        sent_at=FIRST_SEND_AT,
    )
    return order


def post_update(factory, sender_id, body, retry_key=None):
    view = UpdateView.as_view()
    headers = {}
    if retry_key:
        headers["HTTP_IDEMPOTENCY_KEY"] = retry_key
    request = factory.post(
        "/private/v1/updates/",
        data={
            "display_name": f"مشتری {sender_id}",
            "chat_type": "private",
            **body,
        },
        format="json",
        HTTP_AUTHORIZATION=f"Bearer {os.environ['BOT_API_TOKEN']}",
        HTTP_X_TELEGRAM_SENDER_ID=str(sender_id),
        **headers,
    )
    return view(request)


@pytest.mark.django_db
def test_revision_fee_replay_and_conflicting_charge_keep_other_payment_effects_unchanged(
    settings, tmp_path, monkeypatch
):
    settings.PRIVATE_DOCUMENT_ROOT = tmp_path / "private-documents"
    monkeypatch.setattr(
        "access.views.require_channel_membership", lambda _telegram_id: None
    )
    monkeypatch.setattr(clock, "now", lambda: SUBMITTED_AT)
    monkeypatch.setattr(
        "payments.services.clock_now", lambda: SUBMITTED_AT
    )
    customer = make_customer(101205)
    inviter = make_customer(101206)
    factory = APIRequestFactory()
    Invitation.objects.create(inviter=inviter, invited=customer)
    grant = WalletGrant.objects.create(
        customer=customer,
        source_reference="discount:REVISION-SIDE-101205",
        amount=500,
        offering_scope=[],
    )
    WalletLedgerEntry.objects.create(
        customer=customer, grant=grant, amount=500
    )
    order = make_delivered_order(
        customer, "revision-replay-101205", "thesis"
    )
    quote = Quote.objects.get(order=order)

    submitted = post_update(
        factory,
        customer.telegram_id,
        {
            "kind": "callback",
            "text": "revision:submit:revision-replay-101205",
            "revision_text": "اصلاحیه پرداختی",
        },
        "spec10-t02-replay-submit",
    )
    assert submitted.status_code == 200
    revision_reference = submitted.data["reference"]
    revision = Revision.objects.get(reference=revision_reference)
    assert revision.fee == 350
    assert revision.status == "awaiting_fee"

    checkout = post_update(
        factory,
        customer.telegram_id,
        {
            "kind": "callback",
            "text": f"pay:revision_fee:{revision_reference}",
        },
    )
    assert checkout.status_code == 200
    payload = checkout.data["invoice"]["payload"]
    attempt_reference = checkout.data["attempt"]["reference"]
    approved = post_update(
        factory,
        customer.telegram_id,
        {
            "kind": "pre_checkout_query",
            "id": "pre-revision-replay-101205",
            "currency": "XTR",
            "total_amount": 350,
            "invoice_payload": payload,
        },
    )
    assert approved.status_code == 200
    assert approved.data == {"ok": True}

    evidence = {
        "kind": "successful_payment",
        "currency": "XTR",
        "total_amount": 350,
        "invoice_payload": payload,
        "telegram_payment_charge_id": "charge-revision-101205",
        "provider_payment_charge_id": "provider-revision-101205",
    }
    settled = post_update(
        factory,
        customer.telegram_id,
        evidence,
        "spec10-t02-replay-a",
    )
    assert settled.status_code == 200
    assert settled.data["revision"]["status"] == "awaiting_confirmation"

    def snapshot():
        return {
            "receipts": PaymentReceipt.objects.filter(
                customer=customer
            ).count(),
            "settled_attempts": PaymentAttempt.objects.filter(
                customer=customer, status="settled"
            ).count(),
            "events": PaymentEvent.objects.filter(customer=customer).count(),
            "cases": PaymentReconciliationCase.objects.filter(
                customer=customer
            ).count(),
            "revision_status": Revision.objects.get(
                pk=revision.pk
            ).status,
            "fee_settled": Revision.objects.get(
                pk=revision.pk
            ).fee_settled_at
            is not None,
            "order_state": Order.objects.get(pk=order.pk).state,
            "order_version": Order.objects.get(pk=order.pk).version,
            "order_title": Order.objects.get(pk=order.pk).title,
            "quote_total": Quote.objects.get(pk=quote.pk).total,
            "quote_option": Quote.objects.get(pk=quote.pk).option,
            "quote_duration": Quote.objects.get(pk=quote.pk).duration,
            "order_obligations": PaymentObligation.objects.filter(
                quote=quote
            ).count(),
            "paid_obligations": PaymentObligation.objects.filter(
                quote=quote, status="paid"
            ).count(),
            "customer_grants": WalletGrant.objects.filter(
                customer=customer
            ).count(),
            "customer_ledger_total": sum(
                WalletLedgerEntry.objects.filter(customer=customer).values_list(
                    "amount", flat=True
                )
            ),
            "reservations": WalletReservation.objects.filter(
                customer=customer
            ).count(),
            "allocations": WalletAllocation.objects.filter(
                grant__customer=customer
            ).count(),
            "referral_rewards": Reward.objects.filter(
                inviter=inviter
            ).count(),
            "inviter_grants": WalletGrant.objects.filter(
                customer=inviter
            ).count(),
            "release_requests": OutboxWork.objects.filter(
                work_type="file_release",
                payload__order_reference=order.reference,
            ).count(),
            "outbox_work": OutboxWork.objects.count(),
            "revision_confirmed_at": Order.objects.get(
                pk=order.pk
            ).revision_confirmed_at,
            "revision_due_at": Order.objects.get(
                pk=order.pk
            ).revision_due_at,
        }

    expected = {
        "receipts": 1,
        "settled_attempts": 1,
        "events": 1,
        "cases": 0,
        "revision_status": "awaiting_confirmation",
        "fee_settled": True,
        "order_state": "delivered",
        "order_version": 2,
        "order_title": "پایان‌نامه",
        "quote_total": 700,
        "quote_option": "rush",
        "quote_duration": 3,
        "order_obligations": 2,
        "paid_obligations": 2,
        "customer_grants": 1,
        "customer_ledger_total": 500,
        "reservations": 0,
        "allocations": 0,
        "referral_rewards": 0,
        "inviter_grants": 0,
        "release_requests": 0,
        "outbox_work": 0,
        "revision_confirmed_at": None,
        "revision_due_at": None,
    }
    assert snapshot() == expected
    receipt = PaymentReceipt.objects.get(
        attempt__reference=attempt_reference
    )
    assert receipt.purpose == "revision_fee"

    replay = post_update(
        factory,
        customer.telegram_id,
        evidence,
        "spec10-t02-replay-b",
    )
    assert replay.status_code == 200
    assert replay.data == settled.data
    assert snapshot() == expected

    conflicting = post_update(
        factory,
        customer.telegram_id,
        {
            **evidence,
            "telegram_payment_charge_id": "charge-revision-101205-extra",
            "provider_payment_charge_id": (
                "provider-revision-101205-extra"
            ),
        },
        "spec10-t02-replay-c",
    )
    assert conflicting.status_code == 200
    assert snapshot() == {
        **expected,
        "events": 2,
        "cases": 1,
    }
    case = PaymentReconciliationCase.objects.get(customer=customer)
    assert case.kind == "conflicting_payment"
    assert case.reason == "revision_fee_already_settled"
    assert case.status == "pending"
    assert case.purpose == "revision_fee"
    assert case.amount == 350
    assert case.currency == "XTR"
    assert case.invoice_payload == payload
    assert case.telegram_payment_charge_id == (
        "charge-revision-101205-extra"
    )
