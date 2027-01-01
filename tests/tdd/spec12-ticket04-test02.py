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
from outbox.dispatch import dispatch_due  # noqa: E402
from outbox.models import OutboxWork  # noqa: E402
from outbox.worker import process_outbox_work  # noqa: E402


class RecordingQueue:
    def __init__(self):
        self.ids = []

    def enqueue(self, work_id):
        self.ids.append(work_id)


class RecordingTelegram:
    def __init__(self):
        self.messages = []

    def send_message(self, chat_id, text):
        self.messages.append((chat_id, text))
        return {"ok": True, "result": {"message_id": len(self.messages)}}


def healthy_capacity_probe(_path):
    return (100 * 1024**3, 20 * 1024**3, 80 * 1024**3)


def record_healthy_heartbeats(at):
    record_heartbeat("poller", at=at, detail={"empty_poll": True})
    record_heartbeat("dispatcher", at=at, detail={"dispatched": 0})


@pytest.mark.django_db
def test_postgres_dispatch_and_worker_failures_are_detected_and_recover(
    settings,
):
    settings.DEPLOYMENT_CHECK_INTERVAL_SECONDS = 60
    base = datetime(2027, 1, 1, 12, 0, tzinfo=timezone.utc)
    record_healthy_heartbeats(base)

    broken_database = run_deployment_checks(
        now=base,
        interval_seconds=60,
        database=lambda: (_ for _ in ()).throw(RuntimeError("postgres down")),
        capacity_probe=healthy_capacity_probe,
    )
    assert broken_database.check("postgres").passed is False
    assert any(alert.name == "postgres" for alert in broken_database.alerts)
    restored_database = run_deployment_checks(
        now=base,
        interval_seconds=60,
        database=lambda: True,
        capacity_probe=healthy_capacity_probe,
    )
    assert restored_database.check("postgres").passed is True

    work = OutboxWork.objects.create(
        work_type="notification",
        status="pending",
        effect_key="drill-dependency-notification",
        target_version=1,
        payload={"telegram_id": 424242, "text": "drill notification"},
        next_retry_at=base - timedelta(seconds=120),
    )
    OutboxWork.objects.filter(pk=work.pk).update(
        created_at=base - timedelta(seconds=120)
    )
    record_heartbeat("dispatcher", at=base - timedelta(seconds=120))

    dispatch_down = run_deployment_checks(
        now=base,
        interval_seconds=60,
        database=lambda: True,
        capacity_probe=healthy_capacity_probe,
    )
    assert dispatch_down.check("dispatch").passed is False
    assert dispatch_down.check("worker").passed is True

    queue = RecordingQueue()
    dispatched = dispatch_due(queue, now=base)
    assert dispatched == [work.pk]
    record_heartbeat("dispatcher", at=base)

    worker_down = run_deployment_checks(
        now=base + timedelta(seconds=60),
        interval_seconds=60,
        database=lambda: True,
        capacity_probe=healthy_capacity_probe,
    )
    assert worker_down.check("dispatch").passed is True
    assert worker_down.check("worker").passed is False
    assert any(alert.name == "worker" for alert in worker_down.alerts)

    telegram = RecordingTelegram()
    completed = process_outbox_work(
        work.pk, telegram=telegram, now=base + timedelta(seconds=61)
    )
    assert completed.status == "completed"
    assert completed.completed_at is not None
    assert telegram.messages == [(424242, "drill notification")]

    record_healthy_heartbeats(base + timedelta(seconds=61))
    recovered = run_deployment_checks(
        now=base + timedelta(seconds=62),
        interval_seconds=60,
        database=lambda: True,
        capacity_probe=healthy_capacity_probe,
    )
    for name in ("postgres", "poller", "dispatch", "worker"):
        assert recovered.check(name).passed is True, name
