from dataclasses import dataclass, field
from datetime import timedelta

from django.conf import settings
from django.db import connection

from access.models import DeploymentHeartbeat


@dataclass(frozen=True)
class HealthCheck:
    name: str
    passed: bool
    status: str
    detail: str = ""
    action: str = ""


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
        lines.append("Deployment health: " + ("healthy" if self.healthy else "unhealthy"))
        return lines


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


def run_deployment_checks(
    *,
    now=None,
    interval_seconds=None,
    database=None,
    capacity_probe=None,
    env=None,
):
    instant = now or _clock_now()
    interval = _interval(interval_seconds)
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
    ]
    return DeploymentHealthReport(checked_at=instant, checks=checks)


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
        return lines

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


def run_failure_drill(*, scenarios=None, now=None):
    base = now or _clock_now()
    selected = list(scenarios) if scenarios else ["poller_progress"]
    report = FailureDrillReport()
    for name in selected:
        if name == "poller_progress":
            report.checks.append(_run_poller_progress_drill(base))
        elif name == "dependency_failures":
            report.checks.append(_run_dependency_failures_drill(base))
        else:
            report.checks.append(
                DrillCheck(
                    name,
                    False,
                    action="Use a documented failure drill scenario name.",
                )
            )
    return report
