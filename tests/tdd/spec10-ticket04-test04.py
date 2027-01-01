import datetime
import json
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
CONFIRM_AT = datetime.datetime(2027, 1, 1, 10, 0, tzinfo=datetime.UTC)
DUE_AT = datetime.datetime(2027, 1, 5, 10, 0, tzinfo=datetime.UTC)
TEHRAN_DUE = "۱۴۰۵/۱۰/۱۵ ۱۳:۳۰"
REQUEST_TEXT = "متن محرمانه اصلاحیه ۱۰۴۰۰۴"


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
        accepted_at=datetime.datetime(2026, 11, 1, 8, 0, tzinfo=datetime.UTC),
        due_at=datetime.datetime(2026, 11, 5, 8, 0, tzinfo=datetime.UTC),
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
        message_id=748,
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
def test_confirmation_sets_exact_96_hour_deadline_displays_tehran_time_and_commits_audit_atomically(
    settings, tmp_path, monkeypatch
):
    settings.PRIVATE_DOCUMENT_ROOT = tmp_path / "private-documents"
    monkeypatch.setattr(
        "access.views.require_channel_membership", lambda _telegram_id: None
    )
    now = {"value": SUBMIT_AT}
    monkeypatch.setattr(clock, "now", lambda: now["value"])
    manager = get_user_model().objects.create_user(
        username="revision-deadline-manager-104004",
        password="unused-password",
        is_staff=True,
        is_superuser=True,
    )
    customer = make_customer(104004)
    factory = APIRequestFactory()
    client = Client()
    client.force_login(manager)
    order = make_delivered_order(customer, "revision-deadline-104004")
    submitted = post_update(
        factory,
        customer.telegram_id,
        {
            "kind": "callback",
            "text": f"revision:submit:{order.reference}",
            "revision_text": REQUEST_TEXT,
        },
        "spec10-04-deadline-submit",
    )
    assert submitted.status_code == 200, submitted.data
    revision = Revision.objects.get(order=order)

    now["value"] = CONFIRM_AT
    confirm_path = reverse(
        "admin:revisions_revision_confirm", args=[revision.pk]
    )
    confirmed = client.post(
        confirm_path,
        {
            "expected_version": "1",
            "correlation_key": "spec10-04-deadline-confirm",
        },
    )
    assert confirmed.status_code == 302
    revision.refresh_from_db()
    order.refresh_from_db()
    assert revision.status == "confirmed"
    assert revision.version == 1
    assert revision.request_text == REQUEST_TEXT
    assert revision.confirmed_at == CONFIRM_AT
    assert revision.due_at == DUE_AT
    assert revision.due_at - revision.confirmed_at == datetime.timedelta(
        hours=96
    )
    assert order.revision_confirmed_at == CONFIRM_AT
    assert order.revision_due_at == DUE_AT
    assert order.accepted_at == datetime.datetime(
        2026, 11, 1, 8, 0, tzinfo=datetime.UTC
    )
    assert order.due_at == datetime.datetime(
        2026, 11, 5, 8, 0, tzinfo=datetime.UTC
    )

    action = ManagerAction.objects.get(
        correlation_key="spec10-04-deadline-confirm"
    )
    assert action.manager_id == manager.pk
    assert action.target_type == "revision"
    assert action.target_id == str(revision.pk)
    assert action.operation == "confirm_revision"
    assert action.before["version"] == 1
    assert action.before["status"] == "awaiting_confirmation"
    assert action.after["status"] == "confirmed"
    assert action.after["version"] == 1
    assert action.after["order_reference"] == order.reference
    assert action.after["confirmed_at"] == CONFIRM_AT.isoformat()
    assert action.after["due_at"] == DUE_AT.isoformat()
    serialized = json.dumps(
        {"before": action.before, "after": action.after}, ensure_ascii=False
    )
    assert REQUEST_TEXT not in serialized
    assert "متن محرمانه" not in serialized
    assert "پایان‌نامه" not in serialized

    change_page = client.get(
        reverse("admin:revisions_revision_change", args=[revision.pk])
    )
    assert change_page.status_code == 200
    change_html = change_page.content.decode()
    assert TEHRAN_DUE in change_html
    assert "Revision deadline" in change_html

    confirm_page = client.get(confirm_path)
    assert confirm_page.status_code == 200
    assert TEHRAN_DUE in confirm_page.content.decode()

    history = post_update(
        factory,
        customer.telegram_id,
        {"kind": "callback", "text": "view:order_history"},
        "spec10-04-deadline-history",
    )
    assert history.status_code == 200
    assert "مهلت اصلاحیه" in history.data["message"]
    assert TEHRAN_DUE in history.data["message"]

    detail = post_update(
        factory,
        customer.telegram_id,
        {"kind": "callback", "text": f"order:{order.reference}"},
        "spec10-04-deadline-detail",
    )
    assert detail.status_code == 200
    assert "مهلت اصلاحیه" in detail.data["message"]
    assert TEHRAN_DUE in detail.data["message"]

    rollback_order = make_delivered_order(
        customer, "revision-deadline-rollback-104004"
    )
    rollback_revision = Revision.objects.create(
        order=rollback_order,
        reference="rev-rollback-104004",
        fee=0,
        status="awaiting_confirmation",
        eligibility="free",
        version=1,
        submitted_at=SUBMIT_AT,
        request_text=REQUEST_TEXT,
    )
    RevisionVersion.objects.create(
        revision=rollback_revision,
        version=1,
        request_text=REQUEST_TEXT,
        submitted_at=SUBMIT_AT,
    )

    def fail_save(self, *args, **kwargs):
        raise RuntimeError("audit write failed")

    monkeypatch.setattr(ManagerAction, "save", fail_save)
    with pytest.raises(RuntimeError, match="audit write failed"):
        revisions.confirm_revision(
            rollback_revision.pk,
            reviewed_version=1,
            actor=manager,
            correlation_key="spec10-04-deadline-rollback",
        )
    rollback_revision.refresh_from_db()
    rollback_order.refresh_from_db()
    assert rollback_revision.status == "awaiting_confirmation"
    assert rollback_revision.confirmed_at is None
    assert rollback_revision.due_at is None
    assert rollback_order.revision_confirmed_at is None
    assert rollback_order.revision_due_at is None
    assert not ManagerAction.objects.filter(
        correlation_key="spec10-04-deadline-rollback"
    ).exists()
