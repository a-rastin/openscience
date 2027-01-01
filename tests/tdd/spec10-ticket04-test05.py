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
from revisions.models import OPEN_REVISION_STATUSES, Revision, RevisionVersion  # noqa: E402

FIRST_SEND_AT = datetime.datetime(2026, 9, 20, 8, 30, tzinfo=datetime.UTC)
OLD_CONFIRMED_AT = datetime.datetime(2026, 10, 1, 9, 0, tzinfo=datetime.UTC)
OLD_DUE_AT = datetime.datetime(2026, 10, 5, 9, 0, tzinfo=datetime.UTC)
SUBMIT_AT = datetime.datetime(2026, 12, 1, 12, 0, tzinfo=datetime.UTC)
CONFIRM_AT = datetime.datetime(2027, 1, 1, 10, 0, tzinfo=datetime.UTC)
DUE_AT = datetime.datetime(2027, 1, 5, 10, 0, tzinfo=datetime.UTC)
ACCEPTED_AT = datetime.datetime(2026, 8, 25, 8, 0, tzinfo=datetime.UTC)
ACCEPTANCE_DUE_AT = datetime.datetime(2026, 8, 29, 8, 0, tzinfo=datetime.UTC)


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
        accepted_at=ACCEPTED_AT,
        due_at=ACCEPTANCE_DUE_AT,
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
        message_id=749,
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
def test_confirmation_replay_two_manager_race_locked_amendments_and_preserved_earlier_deadlines(
    settings, tmp_path, monkeypatch
):
    settings.PRIVATE_DOCUMENT_ROOT = tmp_path / "private-documents"
    monkeypatch.setattr(
        "access.views.require_channel_membership", lambda _telegram_id: None
    )
    now = {"value": SUBMIT_AT}
    monkeypatch.setattr(clock, "now", lambda: now["value"])
    User = get_user_model()
    manager = User.objects.create_user(
        username="revision-replay-manager-104005",
        password="unused-password",
        is_staff=True,
        is_superuser=True,
    )
    second_manager = User.objects.create_user(
        username="revision-replay-manager-b-104005",
        password="unused-password",
        is_staff=True,
        is_superuser=True,
    )
    customer = make_customer(104005)
    factory = APIRequestFactory()
    order = make_delivered_order(customer, "revision-replay-104005")
    old_revision = Revision.objects.create(
        order=order,
        reference="rev-earlier-delivered-104005",
        fee=0,
        status="delivered",
        eligibility="free",
        version=1,
        submitted_at=datetime.datetime(2026, 9, 25, 12, 0, tzinfo=datetime.UTC),
        confirmed_at=OLD_CONFIRMED_AT,
        due_at=OLD_DUE_AT,
        request_text="اصلاحیه پیشین تحویل‌شده",
    )
    RevisionVersion.objects.create(
        revision=old_revision,
        version=1,
        request_text="اصلاحیه پیشین تحویل‌شده",
        submitted_at=old_revision.submitted_at,
    )
    submitted = post_update(
        factory,
        customer.telegram_id,
        {
            "kind": "callback",
            "text": f"revision:submit:{order.reference}",
            "revision_text": "اصلاحیه تازه برای تأیید",
        },
        "spec10-04-replay-submit",
    )
    assert submitted.status_code == 200, submitted.data
    current = Revision.objects.get(
        order=order, status="awaiting_fee"
    )
    Revision.objects.filter(pk=current.pk).update(
        status="awaiting_confirmation", fee_settled_at=SUBMIT_AT
    )
    current.refresh_from_db()
    RevisionVersion.objects.filter(revision=current, version=1).update(
        submitted_at=SUBMIT_AT
    )
    confirm_path = reverse(
        "admin:revisions_revision_confirm", args=[current.pk]
    )
    client = Client()
    client.force_login(manager)
    second_client = Client()
    second_client.force_login(second_manager)

    now["value"] = CONFIRM_AT
    first = client.post(
        confirm_path,
        {
            "expected_version": "1",
            "correlation_key": "spec10-04-replay-confirm",
        },
    )
    assert first.status_code == 302
    current.refresh_from_db()
    order.refresh_from_db()
    assert current.status == "confirmed"
    assert current.confirmed_at == CONFIRM_AT
    assert current.due_at == DUE_AT
    assert current.version == 1
    assert current.request_text == "اصلاحیه تازه برای تأیید"
    assert order.version == 2
    assert order.accepted_at == ACCEPTED_AT
    assert order.due_at == ACCEPTANCE_DUE_AT
    assert order.revision_confirmed_at == CONFIRM_AT
    assert order.revision_due_at == DUE_AT
    old_revision.refresh_from_db()
    assert old_revision.status == "delivered"
    assert old_revision.confirmed_at == OLD_CONFIRMED_AT
    assert old_revision.due_at == OLD_DUE_AT
    assert old_revision.request_text == "اصلاحیه پیشین تحویل‌شده"
    assert ManagerAction.objects.filter(
        correlation_key="spec10-04-replay-confirm"
    ).count() == 1

    now["value"] = datetime.datetime(2027, 1, 3, 10, 0, tzinfo=datetime.UTC)
    replay = client.post(
        confirm_path,
        {
            "expected_version": "1",
            "correlation_key": "spec10-04-replay-confirm",
        },
    )
    assert replay.status_code == 302
    current.refresh_from_db()
    order.refresh_from_db()
    assert current.confirmed_at == CONFIRM_AT
    assert current.due_at == DUE_AT
    assert order.revision_confirmed_at == CONFIRM_AT
    assert order.revision_due_at == DUE_AT
    assert ManagerAction.objects.filter(
        operation="confirm_revision", target_id=str(current.pk)
    ).count() == 1

    competing_manager = second_client.post(
        confirm_path,
        {
            "expected_version": "1",
            "correlation_key": "spec10-04-replay-second-manager",
        },
    )
    assert competing_manager.status_code == 409
    assert b"already confirmed" in competing_manager.content
    current.refresh_from_db()
    order.refresh_from_db()
    assert current.confirmed_at == CONFIRM_AT
    assert current.due_at == DUE_AT
    assert order.revision_confirmed_at == CONFIRM_AT
    assert order.revision_due_at == DUE_AT
    assert ManagerAction.objects.filter(
        operation="confirm_revision", target_id=str(current.pk)
    ).count() == 1
    assert not ManagerAction.objects.filter(
        correlation_key="spec10-04-replay-second-manager"
    ).exists()

    changed_retry = client.post(
        confirm_path,
        {
            "expected_version": "2",
            "correlation_key": "spec10-04-replay-confirm",
        },
    )
    assert changed_retry.status_code == 409
    assert b"Retry key belongs to a different confirmation" in changed_retry.content

    with pytest.raises(revisions.RevisionConfirmRetryConflict):
        revisions.confirm_revision(
            current.pk,
            reviewed_version=2,
            actor=manager,
            correlation_key="spec10-04-replay-confirm",
        )

    assert current.status == "confirmed"
    assert Revision.objects.filter(
        order=order, status__in=OPEN_REVISION_STATUSES
    ).get().pk == current.pk

    later_amendment = post_update(
        factory,
        customer.telegram_id,
        {
            "kind": "callback",
            "text": f"revision:amend:{order.reference}:1",
            "revision_text": "اصلاحیه پس از تأیید",
        },
        "spec10-04-replay-amend",
    )
    assert later_amendment.status_code == 409, later_amendment.data
    assert later_amendment.data["reason"] == "revision_locked"
    current.refresh_from_db()
    order.refresh_from_db()
    assert current.status == "confirmed"
    assert current.request_text == "اصلاحیه تازه برای تأیید"
    assert current.due_at == DUE_AT
    assert order.revision_due_at == DUE_AT
    assert RevisionVersion.objects.filter(revision=current).count() == 1
    assert order.accepted_at == ACCEPTED_AT
    assert order.due_at == ACCEPTANCE_DUE_AT
