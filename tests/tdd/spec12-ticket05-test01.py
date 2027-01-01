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
        "DEPLOYMENT_VERSION": "load-test-01",
    }


@pytest.mark.django_db
def test_slow_upload_does_not_delay_synchronous_pre_checkout_and_unfinished_validation_is_rejected():
    report = run_load_scenarios(
        env=load_env(),
        scenarios=["slow_upload_checkout"],
        version="load-test-01",
    )
    output = "\n".join(report.output_lines())
    assert report.ready is True
    assert "Deployment version: load-test-01" in output
    assert "PASS slow_upload_checkout" in output
    assert "outcome: completed" in output
    for expected in (
        "slow_transfer_did_not_delay_checkout=true",
        "checkout_answer_within_deadline=true",
        "valid_attempt_approved=true",
        "unfinished_validation_rejected=true",
        "unfinished_rejected_within_ten_seconds=true",
        "approval_settled_nothing=true",
    ):
        assert expected in output
    assert "checkout_answer_ms=" in output
    assert "unfinished_answer_ms=" in output
    assert "Load scenarios: passed" in output
    for secret in (
        "812345:load-secret-bot-token",
        "load-secret-drf-token",
        "load-secret-key",
        "-1001111111111",
        "-1002222222222",
        "Load Customer",
    ):
        assert secret not in output
