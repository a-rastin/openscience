import datetime
import os
import re

import pytest

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "openscience.test_settings")

import django

django.setup()

from rest_framework.test import APIRequestFactory  # noqa: E402

from access.models import Customer  # noqa: E402
from access.views import UpdateView  # noqa: E402
from orders.models import DeliverySend, FileReference, Order  # noqa: E402
from outbox import clock  # noqa: E402
from payments.models import PaymentAttempt, PaymentObligation  # noqa: E402
from quotes.models import Quote  # noqa: E402
from revisions.models import Revision  # noqa: E402
from wallet.models import WalletGrant, WalletLedgerEntry  # noqa: E402

FIRST_SEND_AT = datetime.datetime(2026, 8, 1, 8, 30, tzinfo=datetime.UTC)
RECENT_SEND_AT = datetime.datetime(2026, 9, 20, 8, 30, tzinfo=datetime.UTC)
SUBMITTED_AT = datetime.datetime(2026, 10, 1, 12, 0, tzinfo=datetime.UTC)
PERSIAN = re.compile(r"[\u0600-\u06FF]")
FEES = {
    "thesis_proposal": 100,
    "research_proposal": 100,
    "proposal_editing": 100,
    "thesis": 350,
    "thesis_editing": 350,
    "paper": 350,
}


def make_customer(telegram_id):
    return Customer.objects.create(
        telegram_id=telegram_id, display_name=f"مشتری {telegram_id}"
    )


def make_delivered_order(customer, reference, offering, send_at):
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
        order=order, option="standard", total=400, duration=4
    )
    PaymentObligation.objects.create(
        quote=quote, kind="deposit", amount=200, status="paid"
    )
    PaymentObligation.objects.create(
        quote=quote, kind="final_payment", amount=200, status="paid"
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
        message_id=601,
        sent_at=send_at,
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


def give_wallet_credit(customer, reference):
    grant = WalletGrant.objects.create(
        customer=customer,
        source_reference=reference,
        amount=900,
        offering_scope=[],
    )
    WalletLedgerEntry.objects.create(customer=customer, grant=grant, amount=900)
    return grant


@pytest.mark.django_db
def test_offering_fees_and_revision_checkout_after_late_and_additional_requests(
    settings, tmp_path, monkeypatch
):
    settings.PRIVATE_DOCUMENT_ROOT = tmp_path / "private-documents"
    monkeypatch.setattr(
        "access.views.require_channel_membership", lambda _telegram_id: None
    )
    monkeypatch.setattr(clock, "now", lambda: SUBMITTED_AT)
    customer = make_customer(101201)
    factory = APIRequestFactory()
    give_wallet_credit(customer, "discount:REVISION-OFFERINGS-101201")

    for offering, expected_fee in FEES.items():
        late_reference = f"revision-late-{offering}-101201"
        make_delivered_order(
            customer, late_reference, offering, FIRST_SEND_AT
        )
        late = post_update(
            factory,
            customer.telegram_id,
            {
                "kind": "callback",
                "text": f"revision:submit:{late_reference}",
                "revision_text": "متن اصلاحیه",
            },
            f"spec10-t02-late-{offering}",
        )
        assert late.status_code == 200, late.data
        late_body = late.data
        assert late_body["eligibility"] == "paid"
        assert late_body["fee"] == expected_fee
        assert late_body["status"] == "awaiting_fee"
        assert late_body["next_action"] == (
            f"pay:revision_fee:{late_body['reference']}"
        )
        late_revision = Revision.objects.get(order__reference=late_reference)
        assert late_revision.fee == expected_fee
        assert late_revision.status == "awaiting_fee"

        history = post_update(
            factory,
            customer.telegram_id,
            {"kind": "callback", "text": "view:order_history"},
        )
        assert history.status_code == 200
        assert any(
            button["action"] == f"pay:revision_fee:{late_revision.reference}"
            for button in history.data.get("buttons", [])
        )

        checkout = post_update(
            factory,
            customer.telegram_id,
            {
                "kind": "callback",
                "text": f"pay:revision_fee:{late_revision.reference}",
            },
        )
        assert checkout.status_code == 200, checkout.data
        assert checkout.data["view"] == "checkout"
        assert checkout.data["purpose"] == "revision_fee"
        assert checkout.data["revision"]["fee"] == expected_fee
        assert checkout.data["funding"] == {
            "amount_due": expected_fee,
            "credit_applied": 0,
            "external_amount": expected_fee,
        }
        assert checkout.data["attempt"]["purpose"] == "revision_fee"
        assert checkout.data["attempt"]["amount_due"] == expected_fee
        assert checkout.data["attempt"]["credit_applied"] == 0
        assert checkout.data["attempt"]["external_amount"] == expected_fee
        assert checkout.data["attempt"]["currency"] == "XTR"
        assert checkout.data["attempt"]["revision_reference"] == (
            late_revision.reference
        )
        assert checkout.data["invoice"]["currency"] == "XTR"
        assert checkout.data["invoice"]["amount"] == expected_fee
        message = checkout.data["message"]
        assert PERSIAN.search(message)
        assert str(expected_fee) in message
        assert "0" in message
        assert "استار" in message
        assert "اصلاحیه" in message
        assert "اعتبار" in message
        assert "قابل پرداخت" in message
        assert not PaymentAttempt.objects.filter(
            customer=customer,
            purpose="revision_fee",
            revision=late_revision,
        ).exclude(reference=checkout.data["attempt"]["reference"]).exists()
        post_update(
            factory,
            customer.telegram_id,
            {
                "kind": "callback",
                "text": f"pay:cancel:{checkout.data['attempt']['reference']}",
            },
        )

        timely_reference = f"revision-additional-{offering}-101201"
        timely_order = make_delivered_order(
            customer, timely_reference, offering, RECENT_SEND_AT
        )
        Revision.objects.create(
            order=timely_order,
            reference=f"delivered-free-{offering}-101201",
            fee=0,
            status="delivered",
            eligibility="free",
            version=1,
            submitted_at=RECENT_SEND_AT,
        )
        additional = post_update(
            factory,
            customer.telegram_id,
            {
                "kind": "callback",
                "text": f"revision:submit:{timely_reference}",
                "revision_text": "اصلاحیه دوم",
            },
            f"spec10-t02-additional-{offering}",
        )
        assert additional.status_code == 200, additional.data
        assert additional.data["eligibility"] == "paid"
        assert additional.data["fee"] == expected_fee
        assert additional.data["status"] == "awaiting_fee"
        additional_revision = Revision.objects.get(
            order=timely_order, status="awaiting_fee"
        )
        assert additional_revision.fee == expected_fee
        assert additional_revision.eligibility == "paid"
        additional_checkout = post_update(
            factory,
            customer.telegram_id,
            {
                "kind": "callback",
                "text": (
                    f"pay:revision_fee:{additional_revision.reference}"
                ),
            },
        )
        assert additional_checkout.status_code == 200
        assert additional_checkout.data["funding"] == {
            "amount_due": expected_fee,
            "credit_applied": 0,
            "external_amount": expected_fee,
        }
        post_update(
            factory,
            customer.telegram_id,
            {
                "kind": "callback",
                "text": (
                    f"pay:cancel:"
                    f"{additional_checkout.data['attempt']['reference']}"
                ),
            },
        )
