import os
from datetime import datetime, timedelta, timezone

import pytest

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "openscience.test_settings")

import django

django.setup()

from access.models import Customer, UpdateInbox  # noqa: E402
from openscience.monitoring import (  # noqa: E402
    collect_operational_metrics,
    record_checkout_latency,
    record_heartbeat,
    run_deployment_checks,
)
from orders.models import DeliveryAttempt, FileReference, Order  # noqa: E402
from outbox.models import NotificationAttempt, OutboxWork  # noqa: E402


def healthy_capacity_probe(_path):
    return (100 * 1024**3, 20 * 1024**3, 80 * 1024**3)


@pytest.mark.django_db
def test_operational_metrics_match_known_events_file_sizes_and_send_outcomes(
    settings, tmp_path
):
    settings.DEPLOYMENT_METRICS_WINDOW_HOURS = 24
    settings.DEPLOYMENT_STORAGE_GROWTH_DAYS = 7
    document_root = tmp_path / "private-documents"
    document_root.mkdir()
    settings.PRIVATE_DOCUMENT_ROOT = document_root
    now = datetime(2027, 1, 5, 12, 0, tzinfo=timezone.utc)
    record_heartbeat("poller", at=now, detail={"empty_poll": True})
    record_heartbeat("dispatcher", at=now, detail={"dispatched": 0})

    customer = Customer.objects.create(telegram_id=404001)
    for index, created_at in enumerate(
        (
            now - timedelta(minutes=10) + timedelta(seconds=10),
            now - timedelta(minutes=10) + timedelta(seconds=20),
            now - timedelta(minutes=10) + timedelta(seconds=30),
            now - timedelta(minutes=5),
            now - timedelta(hours=25),
        )
    ):
        row = UpdateInbox.objects.create(
            update_id=900000 + index,
            customer=customer,
            sender_id=customer.telegram_id,
            payload={"kind": "message"},
        )
        UpdateInbox.objects.filter(pk=row.pk).update(created_at=created_at)

    record_checkout_latency(120.5, at=now - timedelta(hours=2))
    record_checkout_latency(480.0, at=now - timedelta(minutes=5))
    record_checkout_latency(999.0, at=now - timedelta(hours=25))

    order = Order.objects.create(
        customer=customer,
        reference="opaque-metrics-order",
        title="Metrics order",
    )
    first_document = FileReference.objects.create(
        order=order,
        reference="opaque-metrics-doc-1",
        purpose="proposal",
        size=1000,
    )
    second_document = FileReference.objects.create(
        order=order,
        reference="opaque-metrics-doc-2",
        purpose="archive",
        size=2500,
    )
    FileReference.objects.create(
        order=order,
        reference="opaque-metrics-doc-3",
        purpose="archive",
        size=9999,
    )
    oldest_work = OutboxWork.objects.create(
        work_type="document_mirror",
        status="pending",
        effect_key="metrics-oldest-work",
        target_version=1,
        payload={"document_reference": first_document.reference},
        next_retry_at=now,
    )
    OutboxWork.objects.filter(pk=oldest_work.pk).update(
        created_at=now - timedelta(minutes=45)
    )
    release_work = OutboxWork.objects.create(
        work_type="file_release",
        status="pending",
        effect_key="metrics-release-work",
        target_version=1,
        payload={"document_reference": second_document.reference},
        next_retry_at=now,
    )
    OutboxWork.objects.filter(pk=release_work.pk).update(
        created_at=now - timedelta(minutes=10)
    )
    completed_document = OutboxWork.objects.create(
        work_type="file_release",
        status="completed",
        effect_key="metrics-completed-work",
        target_version=1,
        payload={"document_reference": "opaque-metrics-doc-3"},
        completed_at=now - timedelta(minutes=1),
        next_retry_at=now - timedelta(minutes=1),
    )
    OutboxWork.objects.filter(pk=completed_document.pk).update(
        created_at=now - timedelta(minutes=20)
    )

    NotificationAttempt.objects.create(
        work=oldest_work,
        customer=customer,
        recipient_telegram_id=customer.telegram_id,
        attempted_at=now - timedelta(hours=1),
        outcome="failed",
        failure_reason="telegram_failure",
    )
    NotificationAttempt.objects.create(
        work=oldest_work,
        customer=customer,
        recipient_telegram_id=customer.telegram_id,
        attempted_at=now - timedelta(hours=2),
        outcome="succeeded",
    )
    NotificationAttempt.objects.create(
        work=oldest_work,
        customer=customer,
        recipient_telegram_id=customer.telegram_id,
        attempted_at=now - timedelta(hours=25),
        outcome="failed",
    )
    DeliveryAttempt.objects.create(
        order=order,
        file_reference=first_document,
        work=oldest_work,
        kind="initial",
        version=1,
        recipient_telegram_id=customer.telegram_id,
        status="failed",
        failure_reason="telegram_failure",
    )
    DeliveryAttempt.objects.filter(
        order=order, file_reference=first_document
    ).update(created_at=now - timedelta(hours=3))

    for name, size, age_days in (
        ("first.pdf", 300, 1),
        ("second.docx", 400, 3),
        ("outside-window.pdf", 500, 8),
    ):
        path = document_root / name
        path.write_bytes(b"x" * size)
        timestamp = (now - timedelta(days=age_days)).timestamp()
        os.utime(path, (timestamp, timestamp))

    metrics = collect_operational_metrics(now=now)
    assert metrics["peak_update_rate"].value == 3
    assert metrics["peak_update_rate"].unit == "updates/min"
    assert "last 24 hours" in metrics["peak_update_rate"].window
    assert metrics["checkout_response_latency"].value == 480.0
    assert metrics["checkout_response_latency"].unit == "ms"
    assert "last 24 hours" in metrics["checkout_response_latency"].window
    assert metrics["oldest_pending_job_age"].value == 2700.0
    assert metrics["oldest_pending_job_age"].unit == "seconds"
    assert metrics["queued_file_bytes"].value == 3500
    assert metrics["queued_file_bytes"].unit == "bytes"
    assert metrics["daily_storage_growth"].value == 100.0
    assert metrics["daily_storage_growth"].unit == "bytes/day"
    assert "last 7 days" in metrics["daily_storage_growth"].window
    assert metrics["failed_sends"].value == 2
    assert metrics["failed_sends"].unit == "sends"
    assert "last 24 hours" in metrics["failed_sends"].window

    report = run_deployment_checks(
        now=now,
        database=lambda: True,
        capacity_probe=healthy_capacity_probe,
    )
    output = "\n".join(report.output_lines())
    assert output.count("peak_update_rate=3 updates/min") == 1
    assert "checkout_response_latency=480.0 ms" in output
    assert "oldest_pending_job_age=2700.0 seconds" in output
    assert "queued_file_bytes=3500 bytes" in output
    assert "daily_storage_growth=100.0 bytes/day" in output
    assert "failed_sends=2 sends" in output
    for forbidden in (
        "opaque-metrics-order",
        "opaque-metrics-doc-1",
        "Metrics order",
        "first.pdf",
        "second.docx",
    ):
        assert forbidden not in output
