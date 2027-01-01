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
from revisions.models import Revision  # noqa: E402
from revisions.services import add_solar_hijri_month  # noqa: E402

FIRST_SEND_AT = datetime.datetime(2026, 9, 22, 8, 30, tzinfo=datetime.UTC)
REDELIVERY_AT = datetime.datetime(2026, 9, 25, 10, 0, tzinfo=datetime.UTC)
CUTOFF_AT = datetime.datetime(2026, 10, 22, 8, 30, tzinfo=datetime.UTC)
ONE_SECOND_LATER = datetime.datetime(
    2026, 10, 22, 8, 30, 1, tzinfo=datetime.UTC
)


def make_customer(telegram_id):
    return Customer.objects.create(
        telegram_id=telegram_id, display_name=f"مشتری {telegram_id}"
    )


def make_delivered_order(customer, reference, *, redelivery=False):
    order = Order.objects.create(
        customer=customer,
        reference=reference,
        title="پایان‌نامه",
        researcher_name="پژوهشگر",
        offering="paper",
        state="delivered",
        intake_completed=True,
        version=2,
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
        message_id=505,
        sent_at=FIRST_SEND_AT,
    )
    if redelivery:
        DeliverySend.objects.create(
            order=order,
            file_reference=archive,
            version=order.version,
            recipient_telegram_id=customer.telegram_id,
            message_id=506,
            sent_at=REDELIVERY_AT,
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


def test_solar_hijri_month_clamps_to_last_valid_day_same_tehran_wall_time():
    assert add_solar_hijri_month(FIRST_SEND_AT) == CUTOFF_AT
    # 31 Farvardin 1405 noon -> 31 Ordibehesht 1405 noon.
    assert add_solar_hijri_month(
        datetime.datetime(2026, 4, 20, 8, 30, tzinfo=datetime.UTC)
    ) == datetime.datetime(2026, 5, 21, 8, 30, tzinfo=datetime.UTC)
    # 29 Esfand 1404 noon -> 29 Farvardin 1405 noon.
    assert add_solar_hijri_month(
        datetime.datetime(2026, 3, 20, 8, 30, tzinfo=datetime.UTC)
    ) == datetime.datetime(2026, 4, 18, 8, 30, tzinfo=datetime.UTC)
    # 30 Mehr 1405 noon -> 30 Bahman 1405 noon.
    assert add_solar_hijri_month(
        datetime.datetime(2027, 1, 20, 8, 30, tzinfo=datetime.UTC)
    ) == datetime.datetime(2027, 2, 19, 8, 30, tzinfo=datetime.UTC)


@pytest.mark.django_db
def test_revision_cutoff_includes_cutoff_instant_and_ignores_redelivery(
    settings, tmp_path, monkeypatch
):
    settings.PRIVATE_DOCUMENT_ROOT = tmp_path / "private-documents"
    monkeypatch.setattr(
        "access.views.require_channel_membership", lambda _telegram_id: None
    )
    customer = make_customer(101005)
    first_order = make_delivered_order(
        customer, "revision-calendar-first-101005", redelivery=True
    )
    second_order = make_delivered_order(
        customer, "revision-calendar-second-101005"
    )
    factory = APIRequestFactory()

    monkeypatch.setattr(clock, "now", lambda: CUTOFF_AT)
    prompt = post_update(
        factory,
        customer.telegram_id,
        {
            "kind": "callback",
            "text": f"revision:start:{first_order.reference}",
        },
        "spec10-04-first-prompt",
    )
    assert prompt.status_code == 200
    free = post_update(
        factory,
        customer.telegram_id,
        {"kind": "message", "text": "اصلاحیه در لحظه پایان مهلت"},
        "spec10-04-first-submit",
    )
    assert free.status_code == 200
    assert free.data["eligibility"] == "free"
    assert free.data["fee"] == 0
    assert free.data["next_action"] == "await_confirmation"
    assert free.data["submitted_at"] == CUTOFF_AT.isoformat()
    assert free.data["revision"]["status"] == "awaiting_confirmation"

    monkeypatch.setattr(clock, "now", lambda: ONE_SECOND_LATER)
    prompt = post_update(
        factory,
        customer.telegram_id,
        {
            "kind": "callback",
            "text": f"revision:start:{second_order.reference}",
        },
        "spec10-04-second-prompt",
    )
    assert prompt.status_code == 200
    paid = post_update(
        factory,
        customer.telegram_id,
        {"kind": "message", "text": "اصلاحیه یک ثانیه بعد"},
        "spec10-04-second-submit",
    )
    assert paid.status_code == 200
    assert paid.data["eligibility"] == "paid"
    assert paid.data["fee"] == 350
    assert paid.data["next_action"] == (
        f"pay:revision_fee:{paid.data['reference']}"
    )
    assert paid.data["revision"]["status"] == "awaiting_fee"
    assert paid.data["submitted_at"] == ONE_SECOND_LATER.isoformat()

    first_revision = Revision.objects.get(order=first_order)
    second_revision = Revision.objects.get(order=second_order)
    assert first_revision.submitted_at == CUTOFF_AT
    assert first_revision.eligibility == "free"
    assert first_revision.fee == 0
    assert first_revision.status == "awaiting_confirmation"
    assert second_revision.submitted_at == ONE_SECOND_LATER
    assert second_revision.eligibility == "paid"
    assert second_revision.fee == 350
    assert second_revision.status == "awaiting_fee"
    assert Revision.objects.filter(
        order=first_order, eligibility="free"
    ).count() == 1
    assert Revision.objects.filter(
        order=second_order, eligibility="free"
    ).count() == 0
