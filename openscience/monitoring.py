from dataclasses import dataclass, field
from datetime import timedelta

from django.conf import settings
from django.utils import timezone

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
    checks = [_check_poller(instant, interval)]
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


def run_failure_drill(*, scenarios=None, now=None):
    base = now or _clock_now()
    selected = list(scenarios) if scenarios else ["poller_progress"]
    report = FailureDrillReport()
    for name in selected:
        if name == "poller_progress":
            report.checks.append(_run_poller_progress_drill(base))
        else:
            report.checks.append(
                DrillCheck(
                    name,
                    False,
                    action="Use a documented failure drill scenario name.",
                )
            )
    return report
