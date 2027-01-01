import os

import pytest

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "openscience.test_settings")

import django

django.setup()

from openscience.load_scenarios import run_load_scenarios  # noqa: E402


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
        "DEPLOYMENT_VERSION": "load-test-05",
    }


@pytest.mark.django_db
def test_backlog_scenario_records_metrics_drains_queue_with_workers_and_keeps_checkout_responsive_with_one_poller(
    settings, tmp_path
):
    settings.PRIVATE_DOCUMENT_ROOT = tmp_path / "private-documents"
    report = run_load_scenarios(
        env=load_env(),
        scenarios=["backlog_drainage"],
        version="load-test-05",
        workers=3,
    )
    output = "\n".join(report.output_lines())
    assert report.ready is True, output
    assert "PASS backlog_drainage" in output
    assert "outcome: completed" in output
    for expected in (
        "workload_updates=5",
        "resource_transfer_max_concurrency=",
        "resource_transfer_max_in_flight_bytes=",
        "resource_transfer_min_free_bytes=",
        "peak_update_rate=",
        "checkout_response_latency=",
        "oldest_pending_job_age=",
        "queued_file_bytes=",
        "failed_sends=",
        "worker_count=3",
        "queue_drained=true",
        "checkout_responsive=true",
        "poller_count=1",
        "one_poller=true",
    ):
        assert expected in output
    assert "Load scenarios: passed" in output
    for secret in (
        "812345:load-secret-bot-token",
        "load-secret-drf-token",
        "-1001111111111",
        "-1002222222222",
        "Load Backlog Customer",
    ):
        assert secret not in output
