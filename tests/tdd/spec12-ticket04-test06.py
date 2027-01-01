import asyncio
import contextlib
import os
from pathlib import Path

import pytest

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "openscience.test_settings")

import django

django.setup()

from django.core.management import call_command  # noqa: E402
from django.test import Client  # noqa: E402

from access.models import DeploymentHeartbeat  # noqa: E402

ROOT = Path(__file__).resolve().parents[2]


@pytest.mark.asyncio
async def test_successful_empty_poll_reports_poller_heartbeat():
    from bot.poller import UpdatePoller

    class EmptyBot:
        async def get_updates(self, **kwargs):
            return []

    class HeartbeatBackend:
        def __init__(self):
            self.poll_counts = []

        async def report_poll(self, *, update_count=0):
            self.poll_counts.append(update_count)

    backend = HeartbeatBackend()
    poller = UpdatePoller(EmptyBot(), backend, idle_delay=0.001)
    task = asyncio.create_task(poller.run_forever())
    try:
        deadline = asyncio.get_running_loop().time() + 1.0
        while len(backend.poll_counts) < 2:
            if asyncio.get_running_loop().time() > deadline:
                raise AssertionError("empty polls did not report heartbeats")
            await asyncio.sleep(0.005)
    finally:
        task.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await task
    assert backend.poll_counts[:2] == [0, 0]


@pytest.mark.django_db
def test_heartbeat_endpoint_and_dispatcher_command_record_progress(settings, monkeypatch):
    settings.BOT_API_TOKEN = "endpoint-bot-token"
    DeploymentHeartbeat.objects.all().delete()
    client = Client()
    rejected = client.post(
        "/private/v1/poller-heartbeat/",
        data={"update_count": 0},
        content_type="application/json",
        HTTP_AUTHORIZATION="Bearer invalid-token",
    )
    assert rejected.status_code == 401
    assert not DeploymentHeartbeat.objects.exists()

    accepted = client.post(
        "/private/v1/poller-heartbeat/",
        data={"update_count": 0},
        content_type="application/json",
        HTTP_AUTHORIZATION="Bearer endpoint-bot-token",
    )
    assert accepted.status_code == 200
    poller = DeploymentHeartbeat.objects.get(component="poller")
    assert poller.detail.get("empty_poll") is True

    import outbox.management.commands.dispatch_outbox as dispatch_command

    class FakeQueue:
        def enqueue(self, work_id):
            pass

    monkeypatch.setattr(dispatch_command, "CeleryQueue", lambda: FakeQueue())
    call_command("dispatch_outbox", stdout=open(os.devnull, "w"))
    dispatcher = DeploymentHeartbeat.objects.get(component="dispatcher")
    assert dispatcher.last_success_at is not None


def test_operations_troubleshooting_guide_documents_metrics_failures_workers_and_redaction():
    guide = (ROOT / "OPERATIONS.md").read_text(encoding="utf-8")
    for text in (
        "manage.py deployment_health",
        "manage.py deployment_drill",
        "/admin/operations/health/",
        "DEPLOYMENT_CHECK_INTERVAL_SECONDS",
        "60 seconds",
        "poller_progress",
        "dependency_failures",
        "operational_metrics",
        "storage_capacity",
        "redaction",
        "idle",
        "stalled",
        "PostgreSQL",
        "dispatcher",
        "worker",
        "temporary disk",
        "persistent volume",
        "DEPLOYMENT_MIN_FREE_BYTES",
        "DEPLOYMENT_MIN_FREE_RATIO",
        "peak_update_rate",
        "updates/min",
        "checkout_response_latency",
        "ms",
        "oldest_pending_job_age",
        "seconds",
        "queued_file_bytes",
        "bytes",
        "daily_storage_growth",
        "bytes/day",
        "failed_sends",
        "sends",
        "last 24 hours",
        "last 7 days",
        "Add workers",
        "one poller",
        "Customer data",
        "payment payloads",
        "document names",
        "credentials",
        "redacted",
    ):
        assert text in guide, text
    deployment = (ROOT / "DEPLOYMENT.md").read_text(encoding="utf-8")
    for text in (
        "OPERATIONS.md",
        "manage.py deployment_health",
        "manage.py deployment_drill",
        "/admin/operations/health/",
        "DEPLOYMENT_CHECK_INTERVAL_SECONDS",
        "peak_update_rate",
        "oldest_pending_job_age",
        "failed_sends",
        "Add workers",
        "one poller",
    ):
        assert text in deployment, text
