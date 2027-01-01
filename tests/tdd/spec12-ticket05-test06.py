import os
from pathlib import Path

import pytest

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "openscience.test_settings")

import django

django.setup()

from access.models import Customer  # noqa: E402
from openscience.load_scenarios import run_load_scenarios  # noqa: E402

ROOT = Path(__file__).resolve().parents[2]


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
        "DEPLOYMENT_VERSION": "load-test-06",
    }


@pytest.mark.django_db
def test_load_scenario_isolation_evidence_and_deployment_documentation(
    settings, tmp_path
):
    settings.PRIVATE_DOCUMENT_ROOT = tmp_path / "private-documents"
    stopped = run_load_scenarios(
        env={**load_env(), "OPENSCIENCE_ENV": "production"},
        scenarios=["slow_upload_checkout"],
        version="prod-stop-06",
    )
    stopped_output = "\n".join(stopped.output_lines())
    assert stopped.ready is False
    assert stopped.checks[0].name == "isolation"
    assert "FAIL isolation" in stopped_output
    assert "stopped: production resources selected" in stopped_output
    assert "Load scenarios: failed" in stopped_output
    assert not Customer.objects.exists()
    for secret in (
        "812345:load-secret-bot-token",
        "load-secret-drf-token",
        "load-secret-key",
        "-1001111111111",
        "-1002222222222",
    ):
        assert secret not in stopped_output

    report = run_load_scenarios(
        env=load_env(),
        scenarios=["slow_upload_checkout"],
        version="load-test-06",
    )
    evidence_path = tmp_path / "load-evidence.txt"
    report.write_evidence(evidence_path)
    evidence = evidence_path.read_text(encoding="utf-8")
    assert report.ready is True
    assert evidence == "\n".join(report.output_lines()) + "\n"
    for secret in (
        "812345:load-secret-bot-token",
        "load-secret-drf-token",
        "load-secret-key",
        "-1001111111111",
        "-1002222222222",
        "Load Commerce Customer",
        "Load Unfinished Customer",
    ):
        assert secret not in evidence

    operations = (ROOT / "OPERATIONS.md").read_text(encoding="utf-8")
    for text in (
        "manage.py deployment_load",
        "slow_upload_checkout",
        "transfer_capacity",
        "transfer_limits",
        "throttled_delivery",
        "backlog_drainage",
        "TRANSFER_MAX_CONCURRENCY",
        "TRANSFER_MAX_IN_FLIGHT_BYTES",
        "TRANSFER_MIN_FREE_BYTES",
        "TRANSFER_TEMP_ROOT",
        "--workers",
        "--evidence",
        "one poller",
        "Add workers",
        "peak_update_rate",
        "checkout_response_latency",
        "oldest_pending_job_age",
        "queued_file_bytes",
        "failed_sends",
        "throttl",
        "redacted",
    ):
        assert text in operations, text
    deployment = (ROOT / "DEPLOYMENT.md").read_text(encoding="utf-8")
    for text in (
        "manage.py deployment_load",
        "slow_upload_checkout",
        "transfer_capacity",
        "transfer_limits",
        "throttled_delivery",
        "backlog_drainage",
        "--workers",
        "scale worker",
        "one poller",
        "OPERATIONS.md",
    ):
        assert text in deployment, text
    checklist = (ROOT / "LAUNCH_CHECKLIST.md").read_text(encoding="utf-8")
    for text in (
        "manage.py deployment_load",
        "slow_upload_checkout",
        "transfer_capacity",
        "transfer_limits",
        "throttled_delivery",
        "backlog_drainage",
        "one poller",
    ):
        assert text in checklist, text
    compose = (ROOT / "compose.yaml").read_text(encoding="utf-8")
    for text in (
        "TRANSFER_MAX_CONCURRENCY",
        "TRANSFER_MAX_IN_FLIGHT_BYTES",
        "TRANSFER_MIN_FREE_BYTES",
    ):
        assert text in compose, text
