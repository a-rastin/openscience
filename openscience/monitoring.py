import os
import shutil
import tempfile
from collections import Counter
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from pathlib import Path

from django.conf import settings
from django.db import connection

from access.models import (
    DeploymentHeartbeat,
    OperationalSample,
    UpdateInbox,
)
from audit.redaction import redact_text

SENSITIVE_ENV_KEYS = (
    "TELEGRAM_BOT_TOKEN",
    "BOT_API_TOKEN",
    "SECRET_KEY",
    "DB_PASSWORD",
    "PUBLIC_CHANNEL_ID",
    "PRIVATE_CHANNEL_ID",
    "STAFF_CHANNEL_ID",
)


def _sensitive_values(env=None):
    env = os.environ if env is None else env
    values = set()
    for key in SENSITIVE_ENV_KEYS:
        for value in (env.get(key), getattr(settings, key, "")):
            if value is None:
                continue
            text = str(value)
            if len(text) >= 3:
                values.add(text)
    return tuple(sorted(values, key=len, reverse=True))


def redact_diagnostic(value, *, env=None):
    text = redact_text(str(value))
    for secret in _sensitive_values(env):
        text = text.replace(secret, "[REDACTED]")
    return text


@dataclass(frozen=True)
class HealthCheck:
    name: str
    passed: bool
    status: str
    detail: str = ""
    action: str = ""


@dataclass(frozen=True)
class Metric:
    name: str
    value: object
    unit: str
    window: str


@dataclass
class DeploymentHealthReport:
    checked_at: object
    checks: list[HealthCheck] = field(default_factory=list)
    metrics: dict = field(default_factory=dict)

    @property
    def healthy(self):
        return bool(self.checks) and all(check.passed for check in self.checks)

    @property
    def alerts(self):
        return [check for check in self.checks if not check.passed]

    def check(self, name):
        return next(check for check in self.checks if check.name == name)

    def output_lines(self):
        lines = [f"Checked at: {self.checked_at.isoformat()}"]
        for check in self.checks:
            label = "PASS" if check.passed else "FAIL"
            line = f"{label} {check.name} {check.status}"
            if check.detail:
                line += f" ({check.detail})"
            lines.append(line)
            if not check.passed and check.action:
                lines.append(f"  action: {check.action}")
        for alert in self.alerts:
            lines.append(f"ALERT {alert.name}: {alert.action}")
        for metric in self.metrics.values():
            lines.append(
                f"{metric.name}={metric.value} {metric.unit} "
                f"({metric.window})"
            )
        lines.append(
            "Deployment health: " + ("healthy" if self.healthy else "unhealthy")
        )
        return [redact_diagnostic(line) for line in lines]


def _clock_now():
    from outbox.clock import now

    return now()


def _interval(interval_seconds):
    if interval_seconds is not None:
        return interval_seconds
    return int(getattr(settings, "DEPLOYMENT_CHECK_INTERVAL_SECONDS", 60))


def record_heartbeat(component, *, at=None, detail=None):
    instant = at or _clock_now()
    heartbeat, _ = DeploymentHeartbeat.objects.update_or_create(
        component=component,
        defaults={
            "last_success_at": instant,
            "detail": detail if isinstance(detail, dict) else {},
        },
    )
    return heartbeat


def record_checkout_latency(duration_ms, *, at=None):
    instant = at or _clock_now()
    return OperationalSample.objects.create(
        kind="checkout_latency_ms",
        value=float(duration_ms),
        recorded_at=instant,
    )


def _default_database_check():
    with connection.cursor() as cursor:
        cursor.execute("SELECT 1")
        cursor.fetchone()
    return True


def _check_postgres(database):
    if database is None:
        probe = _default_database_check
    elif callable(database):
        probe = database
    else:
        probe = lambda: bool(database)
    try:
        passed = bool(probe())
    except Exception:
        passed = False
    if passed:
        return HealthCheck("postgres", True, "ok", "database reachable")
    return HealthCheck(
        "postgres",
        False,
        "failed",
        "database query failed",
        "Restore PostgreSQL reachability and verify the DB_* connection "
        "settings, then rerun the deployment health check.",
    )


def _check_poller(now, interval):
    heartbeat = DeploymentHeartbeat.objects.filter(component="poller").first()
    if heartbeat is None:
        return HealthCheck(
            "poller",
            False,
            "stalled",
            "no successful poll recorded",
            "Check the poller container, Telegram connectivity and that the "
            "poller can reach Django, then confirm successful empty polls.",
        )
    age = max(0.0, (now - heartbeat.last_success_at).total_seconds())
    if age > interval:
        return HealthCheck(
            "poller",
            False,
            "stalled",
            f"no successful poll for {age:.0f}s (interval {interval}s)",
            "Restart the single poller container and check Telegram getUpdates "
            "and Django reachability; keep exactly one poller.",
        )
    return HealthCheck(
        "poller",
        True,
        "idle",
        f"last successful poll {age:.0f}s ago (interval {interval}s)",
    )


def _check_dispatch(now, interval):
    from outbox.models import OutboxWork

    heartbeat = DeploymentHeartbeat.objects.filter(
        component="dispatcher"
    ).first()
    if heartbeat is None:
        return HealthCheck(
            "dispatch",
            False,
            "stalled",
            "no dispatcher run recorded",
            "Start the outbox dispatcher and confirm it leases due work and "
            "submits IDs through Valkey.",
        )
    age = max(0.0, (now - heartbeat.last_success_at).total_seconds())
    if age > interval:
        return HealthCheck(
            "dispatch",
            False,
            "stalled",
            f"no dispatcher run for {age:.0f}s (interval {interval}s)",
            "Restart the dispatcher, check PostgreSQL and Valkey "
            "reachability, and keep the dispatch interval below the health "
            "check interval.",
        )
    cutoff = now - timedelta(seconds=interval)
    if OutboxWork.objects.filter(
        completed_at__isnull=True,
        status="pending",
        lease_expires_at__isnull=True,
        next_retry_at__lte=cutoff,
    ).exists():
        return HealthCheck(
            "dispatch",
            False,
            "stalled",
            "due outbox work was not leased",
            "Check that the dispatcher is running and can reach Valkey, then "
            "rerun the health check.",
        )
    return HealthCheck(
        "dispatch",
        True,
        "ok",
        f"last dispatcher run {age:.0f}s ago (interval {interval}s)",
    )


def _check_worker(now, interval):
    from outbox.models import OutboxWork

    cutoff = now - timedelta(seconds=interval)
    stalled = OutboxWork.objects.filter(
        completed_at__isnull=True,
        status="pending",
        next_retry_at__lte=cutoff,
        lease_expires_at__isnull=False,
    ).exists()
    if stalled:
        return HealthCheck(
            "worker",
            False,
            "stalled",
            "dispatched work was not processed within the check interval",
            "Check Celery worker health and Valkey connectivity; add workers "
            "when queued work keeps growing, and verify a newly completed job.",
        )
    return HealthCheck("worker", True, "ok", "no overdue dispatched work")


def _db_guarded(name, action, probe):
    try:
        return probe()
    except Exception:
        return HealthCheck(
            name,
            False,
            "failed",
            "database query failed",
            action,
        )


def _format_bytes(value):
    if value >= 1024**4:
        return f"{value / 1024**4:.1f} TiB"
    if value >= 1024**3:
        return f"{value / 1024**3:.1f} GiB"
    if value >= 1024**2:
        return f"{value / 1024**2:.1f} MiB"
    if value >= 1024:
        return f"{value / 1024:.1f} KiB"
    return f"{value} B"


def _existing_path(path):
    candidate = Path(path)
    while not candidate.exists() and candidate != candidate.parent:
        candidate = candidate.parent
    return candidate


def _default_capacity_probe(path):
    return shutil.disk_usage(_existing_path(path))


def _check_storage(name, label, path, probe, *, min_free_bytes, min_ratio):
    try:
        total, _used, free = probe(path)
    except Exception:
        return HealthCheck(
            name,
            False,
            "failed",
            f"{label} capacity unavailable",
            f"Check the {label} mount and rerun the deployment health check.",
        )
    ratio = (free / total) if total else 0.0
    detail = (
        f"{label} free {_format_bytes(free)} of {_format_bytes(total)} "
        f"({ratio * 100:.1f}%)"
    )
    if free < min_free_bytes or ratio < min_ratio:
        return HealthCheck(
            name,
            False,
            "warning",
            detail,
            f"Free space on the {label} ({_format_bytes(free)} free). Remove "
            "expired temporary files or expand the persistent volume before "
            "accepting more uploads.",
        )
    return HealthCheck(name, True, "ok", detail)


def collect_operational_metrics(
    *,
    now=None,
    window_hours=None,
    storage_days=None,
    document_root=None,
):
    from orders.models import DeliveryAttempt, FileReference
    from outbox.models import NotificationAttempt, OutboxWork

    instant = now or _clock_now()
    hours = (
        int(window_hours)
        if window_hours is not None
        else int(getattr(settings, "DEPLOYMENT_METRICS_WINDOW_HOURS", 24))
    )
    days = (
        int(storage_days)
        if storage_days is not None
        else int(getattr(settings, "DEPLOYMENT_STORAGE_GROWTH_DAYS", 7))
    )
    window_start = instant - timedelta(hours=hours)
    window_label = f"last {hours} hours"

    update_times = list(
        UpdateInbox.objects.filter(
            created_at__gte=window_start, created_at__lte=instant
        ).values_list("created_at", flat=True)
    )
    buckets = Counter(int(value.timestamp() // 60) for value in update_times)
    peak_updates = max(buckets.values()) if buckets else 0

    latency_samples = list(
        OperationalSample.objects.filter(
            kind="checkout_latency_ms",
            recorded_at__gte=window_start,
            recorded_at__lte=instant,
        ).values_list("value", flat=True)
    )
    checkout_latency = max(latency_samples) if latency_samples else 0.0

    pending_statuses = ("pending", "waiting_for_membership", "uncertain")
    oldest_created = (
        OutboxWork.objects.filter(
            completed_at__isnull=True,
            status__in=pending_statuses,
        )
        .order_by("created_at")
        .values_list("created_at", flat=True)
        .first()
    )
    oldest_pending_age = (
        max(0.0, (instant - oldest_created).total_seconds())
        if oldest_created is not None
        else 0.0
    )

    queued_references = set()
    for work in OutboxWork.objects.filter(
        completed_at__isnull=True,
        status__in=pending_statuses,
        work_type__in=("document_mirror", "file_release"),
    ).only("payload"):
        payload = work.payload if isinstance(work.payload, dict) else {}
        reference = payload.get("document_reference") or payload.get("document")
        if isinstance(reference, str) and reference:
            queued_references.add(reference)
    queued_file_bytes = 0
    if queued_references:
        queued_file_bytes = (
            sum(
                FileReference.objects.filter(
                    reference__in=queued_references,
                    size__isnull=False,
                ).values_list("size", flat=True)
            )
            or 0
        )

    root = Path(
        document_root
        if document_root is not None
        else settings.PRIVATE_DOCUMENT_ROOT
    )
    storage_start = instant - timedelta(days=days)
    added_bytes = 0
    if root.exists():
        for path in root.rglob("*"):
            try:
                if not path.is_file():
                    continue
                stat = path.stat()
            except OSError:
                continue
            modified = datetime.fromtimestamp(
                stat.st_mtime, tz=timezone.utc
            )
            if storage_start <= modified <= instant:
                added_bytes += stat.st_size
    daily_storage_growth = added_bytes / days if days > 0 else 0.0

    failed_notices = NotificationAttempt.objects.filter(
        attempted_at__gte=window_start,
        attempted_at__lte=instant,
        outcome__in=("failed", "uncertain"),
    ).count()
    failed_deliveries = DeliveryAttempt.objects.filter(
        created_at__gte=window_start,
        created_at__lte=instant,
        status__in=("failed", "uncertain"),
    ).count()
    failed_sends = failed_notices + failed_deliveries

    return {
        "peak_update_rate": Metric(
            "peak_update_rate",
            peak_updates,
            "updates/min",
            f"{window_label} (1-minute buckets)",
        ),
        "checkout_response_latency": Metric(
            "checkout_response_latency",
            float(checkout_latency),
            "ms",
            f"{window_label} (maximum)",
        ),
        "oldest_pending_job_age": Metric(
            "oldest_pending_job_age",
            float(oldest_pending_age),
            "seconds",
            "current instant (oldest uncompleted job)",
        ),
        "queued_file_bytes": Metric(
            "queued_file_bytes",
            int(queued_file_bytes),
            "bytes",
            "current instant (distinct queued documents)",
        ),
        "daily_storage_growth": Metric(
            "daily_storage_growth",
            float(daily_storage_growth),
            "bytes/day",
            f"last {days} days (average per UTC day)",
        ),
        "failed_sends": Metric(
            "failed_sends",
            failed_sends,
            "sends",
            f"{window_label} (failed or uncertain attempts)",
        ),
    }


def run_deployment_checks(
    *,
    now=None,
    interval_seconds=None,
    database=None,
    capacity_probe=None,
    env=None,
    document_root=None,
):
    instant = now or _clock_now()
    interval = _interval(interval_seconds)
    probe = capacity_probe or _default_capacity_probe
    min_free_bytes = int(
        getattr(settings, "DEPLOYMENT_MIN_FREE_BYTES", 256 * 1024**2)
    )
    min_ratio = float(
        getattr(settings, "DEPLOYMENT_MIN_FREE_RATIO", 0.10)
    )
    checks = [
        _check_postgres(database),
        _db_guarded(
            "poller",
            "Restore PostgreSQL connectivity before checking poller progress.",
            lambda: _check_poller(instant, interval),
        ),
        _db_guarded(
            "dispatch",
            "Restore PostgreSQL connectivity before checking dispatch.",
            lambda: _check_dispatch(instant, interval),
        ),
        _db_guarded(
            "worker",
            "Restore PostgreSQL connectivity before checking worker progress.",
            lambda: _check_worker(instant, interval),
        ),
        _check_storage(
            "storage_temporary",
            "temporary disk",
            tempfile.gettempdir(),
            probe,
            min_free_bytes=min_free_bytes,
            min_ratio=min_ratio,
        ),
        _check_storage(
            "storage_persistent",
            "persistent volume",
            settings.PRIVATE_DOCUMENT_ROOT,
            probe,
            min_free_bytes=min_free_bytes,
            min_ratio=min_ratio,
        ),
    ]
    try:
        metrics = collect_operational_metrics(
            now=instant, document_root=document_root
        )
    except Exception:
        metrics = {}
    return DeploymentHealthReport(
        checked_at=instant, checks=checks, metrics=metrics
    )


@dataclass(frozen=True)
class DrillCheck:
    name: str
    passed: bool
    evidence: dict = field(default_factory=dict)
    action: str = ""


@dataclass
class FailureDrillReport:
    checks: list[DrillCheck] = field(default_factory=list)

    @property
    def ready(self):
        return bool(self.checks) and all(check.passed for check in self.checks)

    def output_lines(self):
        lines = []
        for check in self.checks:
            lines.append(f"{'PASS' if check.passed else 'FAIL'} {check.name}")
            for key in sorted(check.evidence):
                lines.append(f"  {key}={check.evidence[key]}")
            if not check.passed and check.action:
                lines.append(f"  action: {check.action}")
        lines.append("Failure drill: " + ("passed" if self.ready else "failed"))
        return [redact_diagnostic(line) for line in lines]

    def check(self, name):
        return next(check for check in self.checks if check.name == name)


def _healthy_capacity(_path):
    return (100 * 1024**3, 20 * 1024**3, 80 * 1024**3)


def _run_poller_progress_drill(base):
    previous = DeploymentHeartbeat.objects.filter(component="poller").first()
    saved = (
        (previous.last_success_at, previous.detail)
        if previous is not None
        else None
    )
    try:
        record_heartbeat("poller", at=base, detail={"empty_poll": True})
        idle = run_deployment_checks(
            now=base + timedelta(seconds=30),
            interval_seconds=60,
            database=lambda: True,
            capacity_probe=_healthy_capacity,
        )
        idle_check = idle.check("poller")
        stalled = run_deployment_checks(
            now=base + timedelta(seconds=61),
            interval_seconds=60,
            database=lambda: True,
            capacity_probe=_healthy_capacity,
        )
        stalled_check = stalled.check("poller")
        record_heartbeat(
            "poller", at=base + timedelta(seconds=62), detail={"empty_poll": True}
        )
        recovered = run_deployment_checks(
            now=base + timedelta(seconds=65),
            interval_seconds=60,
            database=lambda: True,
            capacity_probe=_healthy_capacity,
        )
        recovered_check = recovered.check("poller")
        evidence = {
            "empty_poll_idle": str(
                idle_check.passed and idle_check.status == "idle"
            ).lower(),
            "stalled_detected": str(
                not stalled_check.passed and stalled_check.status == "stalled"
            ).lower(),
            "recovered_idle": str(
                recovered_check.passed and recovered_check.status == "idle"
            ).lower(),
        }
        passed = all(value == "true" for value in evidence.values())
        return DrillCheck("poller_progress", passed, evidence)
    finally:
        if saved is None:
            DeploymentHeartbeat.objects.filter(component="poller").delete()
        else:
            DeploymentHeartbeat.objects.update_or_create(
                component="poller",
                defaults={"last_success_at": saved[0], "detail": saved[1]},
            )


class _DrillQueue:
    def __init__(self):
        self.ids = []

    def enqueue(self, work_id):
        self.ids.append(work_id)


class _DrillTelegram:
    def __init__(self):
        self.messages = []

    def send_message(self, chat_id, text):
        self.messages.append((chat_id, text))
        return {"ok": True, "result": {"message_id": len(self.messages)}}


def _save_heartbeats(components):
    saved = {}
    for component in components:
        heartbeat = DeploymentHeartbeat.objects.filter(
            component=component
        ).first()
        if heartbeat is not None:
            saved[component] = (
                heartbeat.last_success_at,
                heartbeat.detail,
            )
    return saved


def _restore_heartbeats(components, saved):
    for component in components:
        if component in saved:
            DeploymentHeartbeat.objects.update_or_create(
                component=component,
                defaults={
                    "last_success_at": saved[component][0],
                    "detail": saved[component][1],
                },
            )
        else:
            DeploymentHeartbeat.objects.filter(component=component).delete()


def _run_dependency_failures_drill(base):
    import uuid

    from outbox.dispatch import dispatch_due
    from outbox.models import OutboxWork
    from outbox.worker import process_outbox_work

    components = ("poller", "dispatcher")
    saved = _save_heartbeats(components)
    work = None
    try:
        record_heartbeat("poller", at=base, detail={"empty_poll": True})
        record_heartbeat("dispatcher", at=base, detail={"dispatched": 0})
        broken = run_deployment_checks(
            now=base,
            interval_seconds=60,
            database=lambda: (_ for _ in ()).throw(
                RuntimeError("postgres down")
            ),
            capacity_probe=_healthy_capacity,
        )
        postgres_detected = not broken.check("postgres").passed
        restored = run_deployment_checks(
            now=base,
            interval_seconds=60,
            database=lambda: True,
            capacity_probe=_healthy_capacity,
        )
        postgres_recovered = restored.check("postgres").passed

        work = OutboxWork.objects.create(
            work_type="notification",
            status="pending",
            effect_key=f"drill-dependency-{uuid.uuid4().hex}",
            target_version=1,
            payload={"telegram_id": 424242, "text": "drill notification"},
            next_retry_at=base - timedelta(seconds=120),
        )
        OutboxWork.objects.filter(pk=work.pk).update(
            created_at=base - timedelta(seconds=120)
        )
        record_heartbeat(
            "dispatcher", at=base - timedelta(seconds=120), detail={}
        )
        dispatch_down = run_deployment_checks(
            now=base,
            interval_seconds=60,
            database=lambda: True,
            capacity_probe=_healthy_capacity,
        )
        dispatch_detected = (
            not dispatch_down.check("dispatch").passed
            and dispatch_down.check("worker").passed
        )

        queue = _DrillQueue()
        dispatch_due(queue, now=base)
        record_heartbeat("dispatcher", at=base, detail={"dispatched": 1})
        worker_down = run_deployment_checks(
            now=base + timedelta(seconds=60),
            interval_seconds=60,
            database=lambda: True,
            capacity_probe=_healthy_capacity,
        )
        worker_detected = (
            worker_down.check("dispatch").passed
            and not worker_down.check("worker").passed
        )

        telegram = _DrillTelegram()
        completed = process_outbox_work(
            work.pk, telegram=telegram, now=base + timedelta(seconds=61)
        )
        new_job_completed = (
            completed.status == "completed"
            and completed.completed_at is not None
            and len(telegram.messages) == 1
        )
        record_heartbeat(
            "poller", at=base + timedelta(seconds=61), detail={"empty_poll": True}
        )
        record_heartbeat(
            "dispatcher",
            at=base + timedelta(seconds=61),
            detail={"dispatched": 0},
        )
        recovered = run_deployment_checks(
            now=base + timedelta(seconds=62),
            interval_seconds=60,
            database=lambda: True,
            capacity_probe=_healthy_capacity,
        )
        dispatch_recovered = recovered.check("dispatch").passed
        worker_recovered = recovered.check("worker").passed
        evidence = {
            "postgres_detected": str(postgres_detected).lower(),
            "dispatch_detected": str(dispatch_detected).lower(),
            "worker_detected": str(worker_detected).lower(),
            "postgres_recovered": str(postgres_recovered).lower(),
            "dispatch_recovered": str(dispatch_recovered).lower(),
            "worker_recovered": str(worker_recovered).lower(),
            "new_job_completed": str(new_job_completed).lower(),
        }
        passed = all(value == "true" for value in evidence.values())
        return DrillCheck("dependency_failures", passed, evidence)
    finally:
        if work is not None:
            OutboxWork.objects.filter(pk=work.pk).delete()
        _restore_heartbeats(components, saved)


def _run_operational_metrics_drill():
    import os
    import tempfile
    import uuid

    from access.models import Customer
    from orders.models import DeliveryAttempt, FileReference, Order
    from outbox.models import NotificationAttempt, OutboxWork

    base = datetime(2030, 1, 5, 12, 0, tzinfo=timezone.utc)
    tag = uuid.uuid4().hex
    customer = None
    order = None
    work = None
    samples = []
    old_root = settings.PRIVATE_DOCUMENT_ROOT
    with tempfile.TemporaryDirectory() as directory:
        root = Path(directory) / "private-documents"
        root.mkdir()
        settings.PRIVATE_DOCUMENT_ROOT = root
        try:
            record_heartbeat("poller", at=base, detail={"empty_poll": True})
            record_heartbeat(
                "dispatcher", at=base, detail={"dispatched": 0}
            )
            customer = Customer.objects.create(telegram_id=9990404001)
            for index, created_at in enumerate(
                (
                    base - timedelta(minutes=10) + timedelta(seconds=10),
                    base - timedelta(minutes=10) + timedelta(seconds=20),
                    base - timedelta(minutes=10) + timedelta(seconds=30),
                    base - timedelta(minutes=5),
                    base - timedelta(hours=25),
                )
            ):
                row = UpdateInbox.objects.create(
                    update_id=999000000 + index,
                    customer=customer,
                    sender_id=customer.telegram_id,
                    payload={"kind": "message"},
                )
                UpdateInbox.objects.filter(pk=row.pk).update(
                    created_at=created_at
                )
            samples = [
                record_checkout_latency(120.5, at=base - timedelta(hours=2)),
                record_checkout_latency(480.0, at=base - timedelta(minutes=5)),
                record_checkout_latency(999.0, at=base - timedelta(hours=25)),
            ]
            order = Order.objects.create(
                customer=customer,
                reference=f"drill-metrics-order-{tag}",
                title="drill metrics",
            )
            first = FileReference.objects.create(
                order=order,
                reference=f"drill-metrics-doc-{tag}-1",
                purpose="proposal",
                size=1000,
            )
            second = FileReference.objects.create(
                order=order,
                reference=f"drill-metrics-doc-{tag}-2",
                purpose="archive",
                size=2500,
            )
            FileReference.objects.create(
                order=order,
                reference=f"drill-metrics-doc-{tag}-3",
                purpose="archive",
                size=9999,
            )
            work = OutboxWork.objects.create(
                work_type="document_mirror",
                status="pending",
                effect_key=f"drill-metrics-work-{tag}-1",
                target_version=1,
                payload={"document_reference": first.reference},
                next_retry_at=base,
            )
            OutboxWork.objects.filter(pk=work.pk).update(
                created_at=base - timedelta(minutes=45)
            )
            release = OutboxWork.objects.create(
                work_type="file_release",
                status="pending",
                effect_key=f"drill-metrics-work-{tag}-2",
                target_version=1,
                payload={"document_reference": second.reference},
                next_retry_at=base,
            )
            OutboxWork.objects.filter(pk=release.pk).update(
                created_at=base - timedelta(minutes=10)
            )
            completed = OutboxWork.objects.create(
                work_type="file_release",
                status="completed",
                effect_key=f"drill-metrics-work-{tag}-3",
                target_version=1,
                payload={"document_reference": f"drill-metrics-doc-{tag}-3"},
                completed_at=base - timedelta(minutes=1),
                next_retry_at=base - timedelta(minutes=1),
            )
            OutboxWork.objects.filter(pk=completed.pk).update(
                created_at=base - timedelta(minutes=20)
            )
            NotificationAttempt.objects.create(
                work=work,
                customer=customer,
                recipient_telegram_id=customer.telegram_id,
                attempted_at=base - timedelta(hours=1),
                outcome="failed",
                failure_reason="telegram_failure",
            )
            NotificationAttempt.objects.create(
                work=work,
                customer=customer,
                recipient_telegram_id=customer.telegram_id,
                attempted_at=base - timedelta(hours=2),
                outcome="succeeded",
            )
            NotificationAttempt.objects.create(
                work=work,
                customer=customer,
                recipient_telegram_id=customer.telegram_id,
                attempted_at=base - timedelta(hours=25),
                outcome="failed",
            )
            DeliveryAttempt.objects.create(
                order=order,
                file_reference=first,
                work=work,
                kind="initial",
                version=1,
                recipient_telegram_id=customer.telegram_id,
                status="failed",
                failure_reason="telegram_failure",
            )
            DeliveryAttempt.objects.filter(
                order=order, file_reference=first
            ).update(created_at=base - timedelta(hours=3))
            for name, size, age_days in (
                ("first.pdf", 300, 1),
                ("second.docx", 400, 3),
                ("outside-window.pdf", 500, 8),
            ):
                path = root / name
                path.write_bytes(b"x" * size)
                timestamp = (base - timedelta(days=age_days)).timestamp()
                os.utime(path, (timestamp, timestamp))
            metrics = collect_operational_metrics(now=base)
            expected_values = {
                "peak_update_rate": 3,
                "checkout_response_latency": 480.0,
                "oldest_pending_job_age": 2700.0,
                "queued_file_bytes": 3500,
                "daily_storage_growth": 100.0,
                "failed_sends": 2,
            }
            evidence = {}
            passed = True
            for name, expected in expected_values.items():
                metric = metrics[name]
                passed = passed and metric.value == expected
                evidence[name] = f"{metric.value} {metric.unit}"
                evidence[f"{name}_window"] = metric.window
            return DrillCheck("operational_metrics", passed, evidence)
        finally:
            settings.PRIVATE_DOCUMENT_ROOT = old_root
            if customer is not None:
                NotificationAttempt.objects.filter(customer=customer).delete()
                UpdateInbox.objects.filter(customer=customer).delete()
                OutboxWork.objects.filter(
                    effect_key__startswith=f"drill-metrics-work-{tag}"
                ).delete()
                if order is not None:
                    DeliveryAttempt.objects.filter(order=order).delete()
                    FileReference.objects.filter(order=order).delete()
                    order.delete()
                customer.delete()
            for sample in samples:
                OperationalSample.objects.filter(pk=sample.pk).delete()


def _run_storage_capacity_drill():
    import tempfile

    gib = 1024**3
    mib = 1024**2
    old_root = settings.PRIVATE_DOCUMENT_ROOT
    with tempfile.TemporaryDirectory() as directory:
        root = Path(directory) / "private-documents"
        root.mkdir()
        settings.PRIVATE_DOCUMENT_ROOT = root
        try:
            def low_probe(path):
                if Path(path).resolve() == root.resolve():
                    return (100 * gib, 99 * gib, 1 * gib)
                return (1 * gib, 1 * gib - 50 * mib, 50 * mib)

            def healthy_probe(_path):
                return (100 * gib, 20 * gib, 80 * gib)

            low = run_deployment_checks(
                now=_clock_now(),
                database=lambda: True,
                capacity_probe=low_probe,
            )
            temporary_low = low.check("storage_temporary")
            persistent_low = low.check("storage_persistent")
            recovered = run_deployment_checks(
                now=_clock_now(),
                database=lambda: True,
                capacity_probe=healthy_probe,
            )
            temporary_ok = recovered.check("storage_temporary")
            persistent_ok = recovered.check("storage_persistent")
            evidence = {
                "temporary_warning_detected": str(
                    not temporary_low.passed
                    and temporary_low.status == "warning"
                    and "temporary" in temporary_low.action.lower()
                ).lower(),
                "persistent_warning_detected": str(
                    not persistent_low.passed
                    and persistent_low.status == "warning"
                    and "persistent" in persistent_low.action.lower()
                ).lower(),
                "temporary_recovered": str(temporary_ok.passed).lower(),
                "persistent_recovered": str(persistent_ok.passed).lower(),
            }
            passed = all(value == "true" for value in evidence.values())
            return DrillCheck("storage_capacity", passed, evidence)
        finally:
            settings.PRIVATE_DOCUMENT_ROOT = old_root


def _run_redaction_drill():
    import uuid

    from django.contrib.auth import get_user_model
    from django.test import Client
    from django.urls import reverse

    from access.models import Customer
    from orders.models import FileReference, Order
    from payments.models import PaymentEvent

    tag = uuid.uuid4().hex
    customer = None
    order = None
    try:
        customer = Customer.objects.create(
            telegram_id=9990405005,
            display_name=f"Secret Customer {tag}",
        )
        order = Order.objects.create(
            customer=customer,
            reference=f"secret-doc-ref-{tag}",
            title=f"Secret Thesis Title {tag}",
        )
        FileReference.objects.create(
            order=order,
            reference=f"secret-doc-ref-{tag}",
            purpose="proposal",
            storage_path=f"secret-path-{tag}/secret-file-{tag}.pdf",
            size=321,
        )
        PaymentEvent.objects.create(
            customer=customer,
            kind="successful_payment",
            currency="XTR",
            total_amount=425,
            invoice_payload=f"secret-payload-{tag}",
            payload={
                "invoice_payload": f"secret-payload-{tag}",
                "display_name": f"Secret Customer {tag}",
                "document_name": f"secret-file-{tag}.pdf",
            },
        )
        report = run_deployment_checks(
            now=_clock_now(),
            database=lambda: True,
            capacity_probe=_healthy_capacity,
        )
        rendered = "\n".join(report.output_lines())
        secrets_to_redact = [
            f"Secret Customer {tag}",
            f"Secret Thesis Title {tag}",
            f"secret-doc-ref-{tag}",
            f"secret-payload-{tag}",
            f"secret-file-{tag}.pdf",
            getattr(settings, "TELEGRAM_BOT_TOKEN", ""),
            getattr(settings, "BOT_API_TOKEN", ""),
            getattr(settings, "SECRET_KEY", ""),
            getattr(settings, "PUBLIC_CHANNEL_ID", ""),
            getattr(settings, "STAFF_CHANNEL_ID", ""),
        ]
        sensitive_redacted = all(
            not secret or secret not in rendered
            for secret in secrets_to_redact
        )
        response = Client().get(
            reverse("operations_health"),
            secure=True,
            HTTP_HOST="127.0.0.1",
        )
        private_view_protected = (
            response.status_code == 302
            and response.get("Location", "").startswith("/admin/login/")
        )
        evidence = {
            "sensitive_data_redacted": str(sensitive_redacted).lower(),
            "private_view_protected": str(private_view_protected).lower(),
        }
        passed = all(value == "true" for value in evidence.values())
        return DrillCheck("redaction", passed, evidence)
    finally:
        if customer is not None:
            PaymentEvent.objects.filter(customer=customer).delete()
            if order is not None:
                FileReference.objects.filter(order=order).delete()
                order.delete()
            customer.delete()


def run_failure_drill(*, scenarios=None, now=None):
    base = now or _clock_now()
    selected = list(scenarios) if scenarios else ["poller_progress"]
    report = FailureDrillReport()
    for name in selected:
        if name == "poller_progress":
            report.checks.append(_run_poller_progress_drill(base))
        elif name == "dependency_failures":
            report.checks.append(_run_dependency_failures_drill(base))
        elif name == "operational_metrics":
            report.checks.append(_run_operational_metrics_drill())
        elif name == "storage_capacity":
            report.checks.append(_run_storage_capacity_drill())
        elif name == "redaction":
            report.checks.append(_run_redaction_drill())
        else:
            report.checks.append(
                DrillCheck(
                    name,
                    False,
                    action="Use a documented failure drill scenario name.",
                )
            )
    return report
