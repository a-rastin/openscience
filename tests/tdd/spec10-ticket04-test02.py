import datetime
import os

import pytest

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "openscience.test_settings")

import django

django.setup()

from django.contrib.auth import get_user_model  # noqa: E402
from django.test import Client  # noqa: E402
from django.urls import reverse  # noqa: E402
from rest_framework.test import APIRequestFactory  # noqa: E402

from access.models import Customer  # noqa: E402
from access.views import UpdateView  # noqa: E402
from audit.models import ManagerAction  # noqa: E402
from orders.models import DeliverySend, FileReference, Order  # noqa: E402
from outbox import clock  # noqa: E402
from payments.models import PaymentAttempt  # noqa: E402
from revisions import services as revisions  # noqa: E402
from revisions.models import Revision  # noqa: E402

LATE_SEND_AT = datetime.datetime(2026, 8, 1, 8, 30, tzinfo=datetime.UTC)
TIMELY_SEND_AT = datetime.datetime(2026, 9, 22, 8, 30, tzinfo=datetime.UTC)
SUBMIT_AT = datetime.datetime(2026, 10, 1, 12, 0, tzinfo=datetime.UTC)
AFTER_CUTOFF_AT = datetime.datetime(2026, 10, 24, 12, 0, tzinfo=datetime.UTC)
CONFIRM_AT = datetime.datetime(2026, 12, 1, 10, 0, tzinfo=datetime.UTC)


def make_customer(telegram_id):
    return Customer.objects.create(
        telegram_id=telegram_id, display_name=f"مشتری {telegram_id}"
    )


def make_delivered_order(customer, reference, sent_at):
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
        message_id=746,
        sent_at=sent_at,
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
def test_confirmation_requires_free_status_or_settled_fee_and_keeps_timely_free_after_cutoff(
    settings, tmp_path, monkeypatch
):
    settings.PRIVATE_DOCUMENT_ROOT = tmp_path / "private-documents"
    monkeypatch.setattr(
        "access.views.require_channel_membership", lambda _telegram_id: None
    )
    now = {"value": SUBMIT_AT}
    monkeypatch.setattr(clock, "now", lambda: now["value"])
    monkeypatch.setattr("payments.services.clock_now", lambda: now["value"])
    manager = get_user_model().objects.create_user(
        username="revision-confirm-manager-104002",
        password="unused-password",
        is_staff=True,
        is_superuser=True,
    )
    customer = make_customer(104002)
    factory = APIRequestFactory()
    client = Client()
    client.force_login(manager)

    free_order = make_delivered_order(
        customer, "revision-confirm-free-104002", TIMELY_SEND_AT
    )
    free_submit = post_update(
        factory,
        customer.telegram_id,
        {
            "kind": "callback",
            "text": f"revision:submit:{free_order.reference}",
            "revision_text": "درخواست رایگان به‌موقع",
        },
        "spec10-04-free-submit",
    )
    assert free_submit.status_code == 200, free_submit.data
    assert free_submit.data["eligibility"] == "free"
    free_revision = Revision.objects.get(order=free_order)

    now["value"] = AFTER_CUTOFF_AT
    free_amend = post_update(
        factory,
        customer.telegram_id,
        {
            "kind": "callback",
            "text": f"revision:amend:{free_order.reference}:1",
            "revision_text": "اصلاحیه پس از پایان مهلت رایگان",
        },
        "spec10-04-free-amend",
    )
    assert free_amend.status_code == 200, free_amend.data
    assert free_amend.data["eligibility"] == "free"
    assert free_amend.data["fee"] == 0
    assert free_amend.data["status"] == "awaiting_confirmation"
    free_revision.refresh_from_db()
    assert free_revision.submitted_at == SUBMIT_AT
    assert free_revision.eligibility == "free"
    assert free_revision.fee == 0
    assert free_revision.status == "awaiting_confirmation"

    now["value"] = CONFIRM_AT
    confirmed_free = revisions.confirm_revision(
        free_revision.pk,
        reviewed_version=2,
        actor=manager,
        correlation_key="spec10-04-free-confirm",
    )
    assert confirmed_free.status == "confirmed"
    assert confirmed_free.version == 2
    assert confirmed_free.confirmed_at == CONFIRM_AT
    assert confirmed_free.due_at == CONFIRM_AT + datetime.timedelta(hours=96)
    free_revision.refresh_from_db()
    free_order.refresh_from_db()
    assert free_revision.eligibility == "free"
    assert free_revision.fee == 0
    assert free_revision.fee_settled_at is None
    assert free_revision.status == "confirmed"
    assert free_order.revision_confirmed_at == CONFIRM_AT
    assert free_order.revision_due_at == CONFIRM_AT + datetime.timedelta(hours=96)

    paid_order = make_delivered_order(
        customer, "revision-confirm-paid-104002", LATE_SEND_AT
    )
    now["value"] = SUBMIT_AT
    paid_submit = post_update(
        factory,
        customer.telegram_id,
        {
            "kind": "callback",
            "text": f"revision:submit:{paid_order.reference}",
            "revision_text": "درخواست پرداختی",
        },
        "spec10-04-paid-submit",
    )
    assert paid_submit.status_code == 200, paid_submit.data
    assert paid_submit.data["eligibility"] == "paid"
    assert paid_submit.data["fee"] == 350
    paid_revision = Revision.objects.get(order=paid_order)
    assert paid_revision.status == "awaiting_fee"

    checkout = post_update(
        factory,
        customer.telegram_id,
        {
            "kind": "callback",
            "text": f"pay:revision_fee:{paid_revision.reference}",
        },
        "spec10-04-paid-checkout",
    )
    assert checkout.status_code == 200, checkout.data
    payload = checkout.data["invoice"]["payload"]
    attempt = PaymentAttempt.objects.get(
        reference=checkout.data["attempt"]["reference"]
    )
    approved = post_update(
        factory,
        customer.telegram_id,
        {
            "kind": "pre_checkout_query",
            "id": "pre-revision-confirm-104002",
            "currency": "XTR",
            "total_amount": 350,
            "invoice_payload": payload,
        },
        "spec10-04-paid-approval",
    )
    assert approved.status_code == 200
    assert approved.data == {"ok": True}
    attempt.refresh_from_db()
    paid_revision.refresh_from_db()
    assert attempt.approved_at is not None
    assert paid_revision.status == "awaiting_fee"
    assert paid_revision.fee_settled_at is None

    confirm_path = reverse(
        "admin:revisions_revision_confirm", args=[paid_revision.pk]
    )
    unpaid_attempt = client.post(
        confirm_path,
        {
            "expected_version": "1",
            "correlation_key": "spec10-04-paid-unpaid-confirm",
        },
    )
    assert unpaid_attempt.status_code == 409
    assert b"fee is not settled" in unpaid_attempt.content
    paid_revision.refresh_from_db()
    paid_order.refresh_from_db()
    assert paid_revision.status == "awaiting_fee"
    assert paid_revision.confirmed_at is None
    assert paid_revision.due_at is None
    assert paid_order.revision_confirmed_at is None
    assert paid_order.revision_due_at is None
    assert not ManagerAction.objects.filter(
        correlation_key="spec10-04-paid-unpaid-confirm"
    ).exists()

    with pytest.raises(revisions.RevisionConfirmUnavailable) as exc_info:
        revisions.confirm_revision(
            paid_revision.pk,
            reviewed_version=1,
            actor=manager,
            correlation_key="spec10-04-paid-service-unpaid",
        )
    assert exc_info.value.reason == "revision_fee_unpaid"

    settled = post_update(
        factory,
        customer.telegram_id,
        {
            "kind": "successful_payment",
            "currency": "XTR",
            "total_amount": 350,
            "invoice_payload": payload,
            "telegram_payment_charge_id": "charge-revision-confirm-104002",
            "provider_payment_charge_id": "provider-revision-confirm-104002",
        },
        "spec10-04-paid-settle",
    )
    assert settled.status_code == 200, settled.data
    assert settled.data["revision"]["status"] == "awaiting_confirmation"
    paid_revision.refresh_from_db()
    assert paid_revision.status == "awaiting_confirmation"
    assert paid_revision.fee_settled_at is not None

    now["value"] = CONFIRM_AT
    confirmed_paid = client.post(
        confirm_path,
        {
            "expected_version": "1",
            "correlation_key": "spec10-04-paid-confirm",
        },
    )
    assert confirmed_paid.status_code == 302
    paid_revision.refresh_from_db()
    paid_order.refresh_from_db()
    assert paid_revision.status == "confirmed"
    assert paid_revision.confirmed_at == CONFIRM_AT
    assert paid_revision.due_at == CONFIRM_AT + datetime.timedelta(hours=96)
    assert paid_order.revision_confirmed_at == CONFIRM_AT
    assert paid_order.revision_due_at == CONFIRM_AT + datetime.timedelta(hours=96)
    assert ManagerAction.objects.filter(
        correlation_key="spec10-04-paid-confirm",
        operation="confirm_revision",
    ).count() == 1
