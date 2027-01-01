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

from access.models import Customer  # noqa: E402
from audit.models import ManagerAction  # noqa: E402
from catalog.models import Rate  # noqa: E402
from orders.models import DocumentMirror, FileReference, Order  # noqa: E402
from outbox.models import OutboxWork  # noqa: E402
from payments.models import PaymentObligation  # noqa: E402
from quotes.models import Quote  # noqa: E402


@pytest.mark.django_db
def test_dashboard_mutations_are_traced_by_correlation_key_and_identical_retries_commit_once():
    manager = get_user_model().objects.create_user(
        username="manager-110202",
        password="unused-password",
        is_staff=True,
        is_superuser=True,
    )
    client = Client()
    client.force_login(manager)

    rate = Rate.objects.get(offering__key="thesis", degree__key="phd")
    original = {
        "base_price": rate.base_price,
        "rush_surcharge": rate.rush_surcharge,
        "standard_days": rate.standard_days,
        "rush_days": rate.rush_days,
        "version": rate.version,
    }
    rate_fields = {
        "base_price": "3300",
        "rush_surcharge": "1000",
        "standard_days": "20",
        "rush_days": "6",
        "version": str(original["version"]),
        "correlation_key": "rate-trace-110202",
        "reason": "Pricing review",
        "_save": "Save",
    }
    rate_url = reverse("admin:catalog_rate_change", args=[rate.pk])
    assert client.post(rate_url, rate_fields, secure=True).status_code == 302
    assert client.post(rate_url, rate_fields, secure=True).status_code == 302
    rate.refresh_from_db()
    assert rate.version == original["version"] + 1
    rate_actions = ManagerAction.objects.filter(
        correlation_key="rate-trace-110202"
    )
    assert rate_actions.count() == 1
    rate_action = rate_actions.get()
    assert rate_action.manager_id == manager.pk
    assert rate_action.created_at is not None
    assert rate_action.target_type == "rate"
    assert rate_action.target_id == str(rate.pk)
    assert rate_action.operation == "update_rate"
    assert rate_action.reason == "Pricing review"
    assert rate_action.before == {
        "base_price": original["base_price"],
        "rush_surcharge": original["rush_surcharge"],
        "standard_days": original["standard_days"],
        "rush_days": original["rush_days"],
    }
    assert rate_action.after == {
        "base_price": 3300,
        "rush_surcharge": 1000,
        "standard_days": 20,
        "rush_days": 6,
    }

    customer = Customer.objects.create(
        telegram_id=110202,
        display_name="Distinctive Customer 110202 secret110202@example.com",
    )
    title = "Distinctive Research Title 110202 secret110202@example.com"
    researcher = "Distinctive Researcher 110202"
    order = Order.objects.create(
        customer=customer,
        reference="order-trace-110202",
        title=title,
        researcher_name=researcher,
        state="awaiting_review",
        offering="thesis_proposal",
        version=1,
        intake_completed=True,
    )
    quote = Quote.objects.create(
        order=order, option="rush", total=850, duration=3
    )
    PaymentObligation.objects.create(
        quote=quote, kind="deposit", amount=425, status="paid"
    )
    accept_url = reverse("admin:orders_order_accept", args=[order.pk])
    accept_fields = {
        "expected_version": "1",
        "correlation_key": "order-accept-110202",
        "reason": "Reviewed version",
    }
    assert client.post(accept_url, accept_fields, secure=True).status_code == 302
    assert client.post(accept_url, accept_fields, secure=True).status_code == 302
    order.refresh_from_db()
    assert order.state == "accepted"
    assert order.version == 2
    order_actions = ManagerAction.objects.filter(
        correlation_key="order-accept-110202"
    )
    assert order_actions.count() == 1
    order_action = order_actions.get()
    assert order_action.manager_id == manager.pk
    assert order_action.created_at is not None
    assert order_action.target_type == "order"
    assert order_action.target_id == str(order.pk)
    assert order_action.operation == "accept_order"
    assert order_action.reason == "Reviewed version"
    assert order_action.before["state"] == "awaiting_review"
    assert order_action.before["version"] == 1
    assert order_action.before["order_reference"] == order.reference
    assert order_action.after["state"] == "accepted"
    assert order_action.after["version"] == 2
    assert order_action.after["order_reference"] == order.reference
    order_serialized = json.dumps(
        {"before": order_action.before, "after": order_action.after},
        ensure_ascii=False,
    )
    for forbidden in (title, researcher, customer.display_name, "secret110202@example.com"):
        assert forbidden not in order_serialized

    document = FileReference.objects.create(
        order=order,
        reference="trace-document-110202",
        purpose="source",
        available=True,
        version=1,
        storage_path="/private/secret-trace-document-110202",
    )
    work = OutboxWork.objects.create(
        work_type="document_mirror",
        status="exhausted",
        effect_key="document_mirror:trace-document-110202",
        target_version=1,
        payload={
            "order_reference": order.reference,
            "document_reference": document.reference,
            "version": 1,
            "purpose": "source",
        },
        attempt_count=3,
        failure_reason="telegram_server_error",
    )
    mirror = DocumentMirror.objects.create(file_reference=document, work=work)
    retry_url = reverse("admin:orders_documentmirror_retry", args=[mirror.pk])
    retry_fields = {
        "correlation_key": "mirror-retry-110202",
        "reason": "Recover staff copy",
    }
    assert client.post(retry_url, retry_fields, secure=True).status_code == 302
    assert client.post(retry_url, retry_fields, secure=True).status_code == 302
    work.refresh_from_db()
    assert work.status == "pending"
    assert work.attempt_count == 0
    retry_actions = ManagerAction.objects.filter(
        correlation_key="mirror-retry-110202"
    )
    assert retry_actions.count() == 1
    retry_action = retry_actions.get()
    assert retry_action.manager_id == manager.pk
    assert retry_action.created_at is not None
    assert retry_action.target_type == "document_mirror"
    assert retry_action.target_id == str(mirror.pk)
    assert retry_action.operation == "retry_document_mirror"
    assert retry_action.reason == "Recover staff copy"
    assert retry_action.before == {
        "status": "exhausted",
        "attempt_count": 3,
        "failure_reason": "telegram_server_error",
    }
    assert retry_action.after == {"status": "pending", "attempt_count": 0}
    assert str(document.storage_path) not in json.dumps(
        {"before": retry_action.before, "after": retry_action.after}
    )
