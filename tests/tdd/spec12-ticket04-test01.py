import os
from datetime import datetime, timedelta, timezone

import pytest

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "openscience.test_settings")

import django

django.setup()

from openscience.monitoring import (  # noqa: E402
    record_heartbeat,
    run_deployment_checks,
)


def healthy_capacity_probe(_path):
    return (100 * 1024**3, 20 * 1024**3, 80 * 1024**3)


@pytest.mark.django_db
def test_stalled_poller_is_distinguished_from_idle_empty_polls_and_recovery():
    base = datetime(2027, 1, 1, 12, 0, tzinfo=timezone.utc)
    record_heartbeat("poller", at=base, detail={"empty_poll": True})
    record_heartbeat("dispatcher", at=base, detail={"dispatched": 0})

    idle = run_deployment_checks(
        now=base + timedelta(seconds=30),
        interval_seconds=60,
        database=lambda: True,
        capacity_probe=healthy_capacity_probe,
    )
    poller = {check.name: check for check in idle.checks}["poller"]
    assert poller.passed is True
    assert poller.status == "idle"
    assert not idle.alerts

    # The process is still running, but its poll loop stopped making progress.
    stalled = run_deployment_checks(
        now=base + timedelta(seconds=61),
        interval_seconds=60,
        database=lambda: True,
        capacity_probe=healthy_capacity_probe,
    )
    poller = {check.name: check for check in stalled.checks}["poller"]
    assert poller.passed is False
    assert poller.status == "stalled"
    assert "poller" in "\n".join(alert.name for alert in stalled.alerts)
    assert any(
        "poller" in alert.name and alert.action for alert in stalled.alerts
    )

    record_heartbeat(
        "poller", at=base + timedelta(seconds=62), detail={"empty_poll": True}
    )
    recovered = run_deployment_checks(
        now=base + timedelta(seconds=65),
        interval_seconds=60,
        database=lambda: True,
        capacity_probe=healthy_capacity_probe,
    )
    poller = {check.name: check for check in recovered.checks}["poller"]
    assert poller.passed is True
    assert poller.status == "idle"
