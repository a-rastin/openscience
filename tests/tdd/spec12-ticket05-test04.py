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
        "DEPLOYMENT_VERSION": "load-test-04",
    }


@pytest.mark.django_db
def test_throttled_failed_and_exhausted_releases_respect_delay_backoff_and_manager_visibility(
    settings, tmp_path
):
    settings.PRIVATE_DOCUMENT_ROOT = tmp_path / "private-documents"
    report = run_load_scenarios(
        env=load_env(),
        scenarios=["throttled_delivery"],
        version="load-test-04",
    )
    output = "\n".join(report.output_lines())
    assert report.ready is True, output
    assert "PASS throttled_delivery" in output
    assert "outcome: completed" in output
    for expected in (
        "rate_limit_delay_honored=true",
        "failed_release_kept_pending=true",
        "transient_failure_backoff=true",
        "exhausted_surfaced_to_manager=true",
    ):
        assert expected in output
    assert "Load scenarios: passed" in output
    for secret in (
        "812345:load-secret-bot-token",
        "load-secret-drf-token",
        "-1001111111111",
        "-1002222222222",
        "load-archive-",
    ):
        assert secret not in output
