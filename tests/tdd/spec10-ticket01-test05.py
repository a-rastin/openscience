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
from payments.models import PaymentObligation  # noqa: E402
from quotes.models import Quote  # noqa: E402
from revisions.models import Revision  # noqa: E402

OLD_SEND_AT = datetime.datetime(2026, 9, 22, 8, 30, tzinfo=datetime.UTC)
RECENT_SEND_AT = datetime.datetime(2026, 11, 25, 12, 0, tzinfo=datetime.UTC)
SUBMITTED_AT = datetime.datetime(2026, 12, 1, 12, 0, tzinfo=datetime.UTC)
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
        title="عنوان سفارش",
        researcher_name="پژوهشگر",
        offering=offering,
        state="delivered",
        intake_completed=True,
        version=3,
    )
    quote = Quote.objects.create(
        order=order, option="rush", total=900, duration=3
    )
    PaymentObligation.objects.create(
        quote=quote, kind="deposit", amount=450, status="paid"
    )
    PaymentObligation.objects.create(
        quote=quote, kind="final_payment", amount=450, status="paid"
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
        message_id=507,
        sent_at=send_at,
    )
    return order


def post_update(factory, sender_id, body, retry_key):
    view = UpdateView.as_view()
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
        HTTP_IDEMPOTENCY_KEY=retry_key,
    )
    return view(request)


@pytest.mark.django_db
def test_offering_fees_for_late_and_previously_claimed_revisions(
    settings, tmp_path, monkeypatch
):
    settings.PRIVATE_DOCUMENT_ROOT = tmp_path / "private-documents"
    monkeypatch.setattr(
        "access.views.require_channel_membership", lambda _telegram_id: None
    )
    monkeypatch.setattr(clock, "now", lambda: SUBMITTED_AT)
    customer = make_customer(101016)
    factory = APIRequestFactory()

    for offering, expected_fee in FEES.items():
        reference = f"revision-fee-{offering}-101016"
        order = make_delivered_order(
            customer, reference, offering, OLD_SEND_AT
        )
        submitted = post_update(
            factory,
            customer.telegram_id,
            {
                "kind": "callback",
                "text": f"revision:submit:{reference}",
                "revision_text": f"اصلاحیه {offering}",
            },
            f"spec10-05-late-{offering}",
        )
        assert submitted.status_code == 200, submitted.data
        body = submitted.data
        assert body["eligibility"] == "paid"
        assert body["fee"] == expected_fee
        assert body["next_action"] == f"pay:revision_fee:{body['reference']}"
        assert body["revision"]["status"] == "awaiting_fee"
        revision = Revision.objects.get(order=order)
        assert revision.fee == expected_fee
        assert revision.status == "awaiting_fee"
        assert revision.eligibility == "paid"
        assert not Revision.objects.filter(
            order=order, eligibility="free"
        ).exists()
        order.refresh_from_db()
        quote = Quote.objects.get(order=order)
        assert (order.state, order.version, order.title) == (
            "delivered",
            3,
            "عنوان سفارش",
        )
        assert (quote.option, quote.total, quote.duration) == (
            "rush",
            900,
            3,
        )
        assert sorted(
            PaymentObligation.objects.filter(quote=quote).values_list(
                "kind", "status"
            )
        ) == [("deposit", "paid"), ("final_payment", "paid")]

    free_order = make_delivered_order(
        customer,
        "revision-fee-free-timely-101016",
        "paper",
        RECENT_SEND_AT,
    )
    free = post_update(
        factory,
        customer.telegram_id,
        {
            "kind": "callback",
            "text": "revision:submit:revision-fee-free-timely-101016",
            "revision_text": "اصلاحیه به‌موقع",
        },
        "spec10-05-free",
    )
    assert free.status_code == 200
    assert free.data["eligibility"] == "free"
    assert free.data["fee"] == 0
    assert free.data["next_action"] == "await_confirmation"
    assert Revision.objects.get(order=free_order).status == "awaiting_confirmation"
    assert (
        Revision.objects.filter(
            order=free_order, eligibility="free"
        ).count()
        == 1
    )

    claimed_order = make_delivered_order(
        customer,
        "revision-fee-claimed-101016",
        "thesis",
        RECENT_SEND_AT,
    )
    Revision.objects.create(
        order=claimed_order,
        reference="previous-free-revision-101016",
        fee=0,
        status="delivered",
        version=1,
        submitted_at=RECENT_SEND_AT,
    )
    claimed = post_update(
        factory,
        customer.telegram_id,
        {
            "kind": "callback",
            "text": "revision:submit:revision-fee-claimed-101016",
            "revision_text": "اصلاحیه دوم",
        },
        "spec10-05-claimed",
    )
    assert claimed.status_code == 200
    assert claimed.data["eligibility"] == "paid"
    assert claimed.data["fee"] == 350
    assert claimed.data["next_action"] == (
        f"pay:revision_fee:{claimed.data['reference']}"
    )
    rows = list(
        Revision.objects.filter(order=claimed_order)
        .order_by("id")
        .values_list("reference", "eligibility", "fee", "status")
    )
    assert rows == [
        (
            "previous-free-revision-101016",
            "paid",
            0,
            "delivered",
        ),
        (
            claimed.data["reference"],
            "paid",
            350,
            "awaiting_fee",
        ),
    ]
