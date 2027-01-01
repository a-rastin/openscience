import os
from datetime import datetime, timezone

import pytest

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "openscience.test_settings")

import django

django.setup()

from django.test import Client  # noqa: E402

from access.models import OperationalSample  # noqa: E402
from openscience.monitoring import collect_operational_metrics  # noqa: E402


@pytest.mark.django_db
def test_pre_checkout_request_records_checkout_response_latency(settings):
    settings.BOT_API_TOKEN = "latency-bot-token"
    client = Client()
    response = client.post(
        "/private/v1/updates/",
        data={
            "kind": "pre_checkout_query",
            "chat_type": "private",
            "invoice_payload": "missing-payload",
            "currency": "XTR",
            "total_amount": 325,
        },
        content_type="application/json",
        HTTP_AUTHORIZATION="Bearer latency-bot-token",
        HTTP_X_TELEGRAM_SENDER_ID="606060",
    )
    assert response.status_code == 200
    sample = OperationalSample.objects.get(kind="checkout_latency_ms")
    assert 0.0 <= sample.value < 10_000.0
    metrics = collect_operational_metrics(
        now=datetime(2030, 1, 1, 12, 0, tzinfo=timezone.utc),
        window_hours=24 * 365 * 100,
    )
    assert metrics["checkout_response_latency"].value == sample.value
    assert metrics["checkout_response_latency"].unit == "ms"
