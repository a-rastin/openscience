import io
import os
from datetime import datetime, timezone

import pytest

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "openscience.test_settings")

import django

django.setup()

from django.contrib.auth import get_user_model  # noqa: E402
from django.core.management import call_command  # noqa: E402
from django.core.management.base import CommandError  # noqa: E402
from django.test import Client  # noqa: E402
from django.urls import reverse  # noqa: E402

from access.models import (  # noqa: E402
    Customer,
    DeploymentHeartbeat,
)
from openscience.monitoring import record_heartbeat  # noqa: E402
from orders.models import FileReference, Order  # noqa: E402
from outbox.clock import now as clock_now  # noqa: E402
from payments.models import PaymentEvent  # noqa: E402

SECRETS = (
    "Secret Customer Name 123",
    "Secret Thesis Title 123",
    "SECRET-PAYLOAD-TOKEN-123",
    "secret-document-name-123.pdf",
    "SECRET-DOCUMENT-REF-123",
    "secret-storage-path-123",
    "SECRET-BOT-TOKEN-123",
    "SECRET-BOT-API-TOKEN-123",
    "SECRET-SECRET-KEY-123",
    "-100999888777",
)


@pytest.mark.django_db
def test_operational_diagnostics_are_private_and_redact_sensitive_data(
    settings, monkeypatch
):
    now = datetime(2027, 1, 1, 12, 0, tzinfo=timezone.utc)
    customer = Customer.objects.create(
        telegram_id=505050, display_name="Secret Customer Name 123"
    )
    order = Order.objects.create(
        customer=customer,
        reference="SECRET-DOCUMENT-REF-123",
        title="Secret Thesis Title 123",
    )
    FileReference.objects.create(
        order=order,
        reference="SECRET-DOCUMENT-REF-123",
        purpose="proposal",
        storage_path="secret-storage-path-123/secret-document-name-123.pdf",
        size=4321,
    )
    PaymentEvent.objects.create(
        customer=customer,
        kind="successful_payment",
        currency="XTR",
        total_amount=425,
        invoice_payload="SECRET-PAYLOAD-TOKEN-123",
        payload={
            "invoice_payload": "SECRET-PAYLOAD-TOKEN-123",
            "display_name": "Secret Customer Name 123",
            "document_name": "secret-document-name-123.pdf",
        },
    )
    monkeypatch.setenv("TELEGRAM_BOT_TOKEN", "SECRET-BOT-TOKEN-123")
    monkeypatch.setenv("BOT_API_TOKEN", "SECRET-BOT-API-TOKEN-123")
    monkeypatch.setenv("SECRET_KEY", "SECRET-SECRET-KEY-123")
    monkeypatch.setenv("PUBLIC_CHANNEL_ID", "-100999888777")
    settings.TELEGRAM_BOT_TOKEN = "SECRET-BOT-TOKEN-123"
    settings.BOT_API_TOKEN = "SECRET-BOT-API-TOKEN-123"
    settings.SECRET_KEY = "SECRET-SECRET-KEY-123"
    settings.PUBLIC_CHANNEL_ID = "-100999888777"
    settings.STAFF_CHANNEL_ID = "-100999888777"
    settings.PRIVATE_CHANNEL_ID = "-100999888777"
    settings.DEPLOYMENT_MIN_FREE_RATIO = 0.01
    settings.DEPLOYMENT_MIN_FREE_BYTES = 1

    DeploymentHeartbeat.objects.all().delete()
    failing_output = io.StringIO()
    with pytest.raises(CommandError):
        call_command("deployment_health", stdout=failing_output)
    failing_text = failing_output.getvalue()
    assert "FAIL poller" in failing_text
    assert "FAIL dispatch" in failing_text
    assert "ALERT poller:" in failing_text
    assert "action:" in failing_text
    for secret in SECRETS:
        assert secret not in failing_text

    record_heartbeat("poller", at=clock_now(), detail={"empty_poll": True})
    record_heartbeat("dispatcher", at=clock_now(), detail={"dispatched": 0})
    healthy_output = io.StringIO()
    call_command("deployment_health", stdout=healthy_output)
    healthy_text = healthy_output.getvalue()
    assert "PASS postgres" in healthy_text
    assert "PASS poller idle" in healthy_text
    assert "PASS dispatch ok" in healthy_text
    assert "daily_storage_growth=" in healthy_text
    for secret in SECRETS:
        assert secret not in healthy_text

    User = get_user_model()
    manager = User.objects.create_user(
        username="operations-manager-120405",
        password="unused-password",
        is_staff=True,
        is_superuser=True,
    )
    outsider = User.objects.create_user(
        username="operations-outsider-120405",
        password="unused-password",
        is_staff=False,
    )
    client = Client()
    anonymous = client.get(reverse("operations_health"), secure=True)
    assert anonymous.status_code == 302
    assert anonymous["Location"].startswith("/admin/login/")

    client.force_login(outsider)
    denied = client.get(reverse("operations_health"), secure=True)
    assert denied.status_code in (302, 403)

    client.force_login(manager)
    page = client.get(reverse("operations_health"), secure=True)
    assert page.status_code == 200
    html = page.content.decode()
    assert "Deployment health" in html
    assert "poller" in html
    assert "peak_update_rate" in html
    for secret in SECRETS:
        assert secret not in html
