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
from revisions import services as revisions  # noqa: E402
from revisions.models import Revision, RevisionVersion  # noqa: E402

FIRST_SEND_AT = datetime.datetime(2026, 9, 22, 8, 30, tzinfo=datetime.UTC)
SUBMIT_AT = datetime.datetime(2026, 10, 1, 12, 0, tzinfo=datetime.UTC)
AMEND_AT = datetime.datetime(2026, 10, 2, 12, 0, tzinfo=datetime.UTC)
CONFIRM_AT = datetime.datetime(2026, 10, 3, 10, 0, tzinfo=datetime.UTC)
DUE_AT = CONFIRM_AT + datetime.timedelta(hours=96)


def make_customer(telegram_id):
    return Customer.objects.create(
        telegram_id=telegram_id, display_name=f"مشتری {telegram_id}"
    )


def make_delivered_order(customer, reference):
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
        message_id=747,
        sent_at=FIRST_SEND_AT,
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
def test_amendment_winning_shows_latest_version_for_fresh_review_and_confirmation_locks_content(
    settings, tmp_path, monkeypatch
):
    settings.PRIVATE_DOCUMENT_ROOT = tmp_path / "private-documents"
    monkeypatch.setattr(
        "access.views.require_channel_membership", lambda _telegram_id: None
    )
    now = {"value": SUBMIT_AT}
    monkeypatch.setattr(clock, "now", lambda: now["value"])
    manager = get_user_model().objects.create_user(
        username="revision-race-manager-104003",
        password="unused-password",
        is_staff=True,
        is_superuser=True,
    )
    customer = make_customer(104003)
    factory = APIRequestFactory()
    client = Client()
    client.force_login(manager)

    amended_order = make_delivered_order(
        customer, "revision-race-amend-first-104003"
    )
    submitted = post_update(
        factory,
        customer.telegram_id,
        {
            "kind": "callback",
            "text": f"revision:submit:{amended_order.reference}",
            "revision_text": "نسخه نخست بررسی",
        },
        "spec10-04-race-submit",
    )
    assert submitted.status_code == 200, submitted.data
    amended_revision = Revision.objects.get(order=amended_order)
    now["value"] = AMEND_AT
    amendment = post_update(
        factory,
        customer.telegram_id,
        {
            "kind": "callback",
            "text": f"revision:amend:{amended_order.reference}:1",
            "revision_text": "نسخه تازه پس از اصلاح",
        },
        "spec10-04-race-amend",
    )
    assert amendment.status_code == 200, amendment.data
    assert amendment.data["version"] == 2

    now["value"] = CONFIRM_AT
    with pytest.raises(revisions.RevisionConfirmStale) as stale_info:
        revisions.confirm_revision(
            amended_revision.pk,
            reviewed_version=1,
            actor=manager,
            correlation_key="spec10-04-race-stale-confirm",
        )
    stale_info.value.revision.refresh_from_db()
    stale_info.value.order.refresh_from_db()
    assert stale_info.value.revision.version == 2
    assert stale_info.value.revision.request_text == "نسخه تازه پس از اصلاح"
    assert stale_info.value.order.revision_confirmed_at is None
    assert stale_info.value.order.revision_due_at is None
    assert not ManagerAction.objects.filter(
        correlation_key="spec10-04-race-stale-confirm"
    ).exists()

    confirm_path = reverse(
        "admin:revisions_revision_confirm", args=[amended_revision.pk]
    )
    stale_admin = client.post(
        confirm_path,
        {
            "expected_version": "1",
            "correlation_key": "spec10-04-race-stale-admin",
        },
    )
    assert stale_admin.status_code == 409
    stale_html = stale_admin.content.decode()
    assert "Latest version is 2" in stale_html
    assert 'name="expected_version" value="2"' in stale_html
    assert "نسخه تازه پس از اصلاح" in stale_html
    amended_revision.refresh_from_db()
    amended_order.refresh_from_db()
    assert amended_revision.status == "awaiting_confirmation"
    assert amended_revision.confirmed_at is None
    assert amended_revision.due_at is None
    assert amended_order.revision_confirmed_at is None
    assert amended_order.revision_due_at is None
    assert not ManagerAction.objects.filter(
        correlation_key="spec10-04-race-stale-admin"
    ).exists()

    fresh = client.post(
        confirm_path,
        {
            "expected_version": "2",
            "correlation_key": "spec10-04-race-fresh",
        },
    )
    assert fresh.status_code == 302
    amended_revision.refresh_from_db()
    amended_order.refresh_from_db()
    assert amended_revision.status == "confirmed"
    assert amended_revision.version == 2
    assert amended_revision.request_text == "نسخه تازه پس از اصلاح"
    assert amended_revision.confirmed_at == CONFIRM_AT
    assert amended_revision.due_at == DUE_AT
    assert amended_order.revision_confirmed_at == CONFIRM_AT
    assert amended_order.revision_due_at == DUE_AT

    locked_amend = post_update(
        factory,
        customer.telegram_id,
        {
            "kind": "callback",
            "text": f"revision:amend:{amended_order.reference}:2",
            "revision_text": "جایگزینی پس از تأیید",
        },
        "spec10-04-race-locked-amend",
    )
    assert locked_amend.status_code == 409, locked_amend.data
    assert locked_amend.data["reason"] == "revision_locked"
    amended_revision.refresh_from_db()
    assert amended_revision.request_text == "نسخه تازه پس از اصلاح"
    assert RevisionVersion.objects.filter(revision=amended_revision).count() == 2

    confirm_first_order = make_delivered_order(
        customer, "revision-race-confirm-first-104003"
    )
    confirm_first_revision = Revision.objects.create(
        order=confirm_first_order,
        reference="rev-confirm-first-104003",
        fee=0,
        status="awaiting_confirmation",
        eligibility="free",
        version=1,
        submitted_at=SUBMIT_AT,
        request_text="محتوای بازبینی‌شده دقیق",
    )
    RevisionVersion.objects.create(
        revision=confirm_first_revision,
        version=1,
        request_text="محتوای بازبینی‌شده دقیق",
        submitted_at=SUBMIT_AT,
    )
    confirmed = revisions.confirm_revision(
        confirm_first_revision.pk,
        reviewed_version=1,
        actor=manager,
        correlation_key="spec10-04-confirm-first",
    )
    assert confirmed.status == "confirmed"
    losing_amend = post_update(
        factory,
        customer.telegram_id,
        {
            "kind": "callback",
            "text": f"revision:amend:{confirm_first_order.reference}:1",
            "revision_text": "محتوای جایگزین بازنده",
        },
        "spec10-04-confirm-first-amend",
    )
    assert losing_amend.status_code == 409, losing_amend.data
    assert losing_amend.data["reason"] == "revision_locked"
    confirm_first_revision.refresh_from_db()
    confirm_first_order.refresh_from_db()
    assert confirm_first_revision.status == "confirmed"
    assert confirm_first_revision.version == 1
    assert confirm_first_revision.request_text == "محتوای بازبینی‌شده دقیق"
    assert confirm_first_revision.confirmed_at == CONFIRM_AT
    assert confirm_first_revision.due_at == DUE_AT
    assert confirm_first_order.revision_due_at == DUE_AT
    assert RevisionVersion.objects.filter(
        revision=confirm_first_revision
    ).count() == 1
