import os
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "openscience.test_settings")

import django

django.setup()

from openscience.monitoring import (  # noqa: E402
    record_heartbeat,
    run_deployment_checks,
)

GIB = 1024**3
MIB = 1024**2


def healthy_probe(_path):
    return (100 * GIB, 20 * GIB, 80 * GIB)


@pytest.mark.django_db
def test_low_temporary_disk_and_nearly_full_persistent_volume_alert_and_clear(
    settings, tmp_path
):
    persistent_root = tmp_path / "private-documents"
    persistent_root.mkdir()
    settings.PRIVATE_DOCUMENT_ROOT = persistent_root
    base = datetime(2027, 1, 1, 12, 0, tzinfo=timezone.utc)
    record_heartbeat("poller", at=base, detail={"empty_poll": True})
    record_heartbeat("dispatcher", at=base, detail={"dispatched": 0})

    def capacity_probe(path):
        if Path(path).resolve() == persistent_root.resolve():
            return (100 * GIB, 99 * GIB, 1 * GIB)
        return (1 * GIB, 1 * GIB - 50 * MIB, 50 * MIB)

    low_temporary = run_deployment_checks(
        now=base,
        interval_seconds=60,
        database=lambda: True,
        capacity_probe=capacity_probe,
    )
    temporary = low_temporary.check("storage_temporary")
    persistent = low_temporary.check("storage_persistent")
    assert temporary.passed is False
    assert temporary.status == "warning"
    assert "temporary" in temporary.action.lower()
    assert persistent.passed is False
    assert persistent.status == "warning"
    assert "persistent" in persistent.action.lower()
    assert {alert.name for alert in low_temporary.alerts} == {
        "storage_temporary",
        "storage_persistent",
    }
    assert "50.0 MiB" in temporary.detail
    assert "1.0 GiB" in persistent.detail

    temporary_only = run_deployment_checks(
        now=base,
        interval_seconds=60,
        database=lambda: True,
        capacity_probe=lambda path: (
            capacity_probe(path)
            if Path(path).resolve() != persistent_root.resolve()
            else (100 * GIB, 20 * GIB, 80 * GIB)
        ),
    )
    assert temporary_only.check("storage_temporary").passed is False
    assert temporary_only.check("storage_persistent").passed is True
    assert {alert.name for alert in temporary_only.alerts} == {
        "storage_temporary"
    }

    recovered = run_deployment_checks(
        now=base + timedelta(seconds=10),
        interval_seconds=60,
        database=lambda: True,
        capacity_probe=healthy_probe,
    )
    assert recovered.check("storage_temporary").passed is True
    assert recovered.check("storage_temporary").status == "ok"
    assert recovered.check("storage_persistent").passed is True
    assert not [alert for alert in recovered.alerts if "storage" in alert.name]
