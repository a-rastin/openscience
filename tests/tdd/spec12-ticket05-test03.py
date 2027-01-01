import os

import pytest

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "openscience.test_settings")

import django

django.setup()

from openscience.load_scenarios import run_load_scenarios  # noqa: E402
from orders.documents import MAX_ARCHIVE_SIZE, MAX_UPLOAD_SIZE  # noqa: E402


def load_env():
    return {
        "OPENSCIENCE_ENV": "test",
        "COMPOSE_PROJECT_NAME": "openscience-test",
        "TELEGRAM_BOT_TOKEN": "812345:load-secret-bot-token",
        "BOT_API_TOKEN": "load-secret-drf-token",
        "SECRET_KEY": "load-secret-key",
        "PUBLIC_CHANNEL_ID": "-1001111111111",
        "PRIVATE_CHANNEL_ID": "-1002222222222",
        "STAFF_CHANNEL_ID": "-1002222222222",
        "SUPPORT_TELEGRAM_CONTACT": "@load_support",
        "SUPPORT_EMAIL": "load-support@example.invalid",
        "DEPLOYMENT_VERSION": "load-test-03",
    }


@pytest.mark.django_db
def test_transfer_limits_accept_exact_limits_and_reject_oversized_without_advancing_intake_or_readiness(
    settings, tmp_path
):
    settings.PRIVATE_DOCUMENT_ROOT = tmp_path / "private-documents"
    assert MAX_UPLOAD_SIZE == 20_000_000
    assert MAX_ARCHIVE_SIZE == 50_000_000
    report = run_load_scenarios(
        env=load_env(),
        scenarios=["transfer_limits"],
        version="load-test-03",
    )
    output = "\n".join(report.output_lines())
    assert report.ready is True, output
    assert "PASS transfer_limits" in output
    assert "outcome: completed" in output
    for expected in (
        "customer_limit_exact_accepted=true",
        "customer_limit_over_rejected=true",
        "intake_not_advanced=true",
        "outgoing_limit_exact_accepted=true",
        "outgoing_limit_over_rejected=true",
        "order_not_marked_ready=true",
    ):
        assert expected in output
    assert "Load scenarios: passed" in output
    assert "load-secret-bot-token" not in output
    assert "load-secret-drf-token" not in output
