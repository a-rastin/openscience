"""Summarize isolated release rehearsal evidence and decide whether production traffic may open."""

import argparse
import json
import sys
from pathlib import Path


LAUNCH_SCENARIOS = (
    "mixed_decline_refund",
    "paid_delivery_membership",
    "free_revision_delivery",
)
LOAD_SCENARIOS = (
    "slow_upload_checkout",
    "transfer_capacity",
    "transfer_limits",
    "throttled_delivery",
    "backlog_drainage",
)
UPGRADE_KINDS = ("upgrade", "compatible_rollback", "incompatible_rollback")


def read_text(path):
    try:
        return Path(path).read_text(encoding="utf-8")
    except OSError:
        return None


def parse_results(texts, required, prefix):
    statuses = {}
    failed = []
    for text in texts:
        if text is None:
            failed.append(f"{prefix}:missing")
            continue
        for line in text.splitlines():
            if line.startswith(("PASS ", "FAIL ")):
                status, name = line.split(None, 1)
                statuses[name.strip()] = status == "PASS"
    for name in required:
        if statuses.get(name) is not True:
            failed.append(f"{prefix}:{name}")
    return statuses, failed


def versions_from(texts):
    versions = set()
    for text in texts:
        if text is None:
            continue
        for line in text.splitlines():
            if line.startswith("Deployment version:"):
                value = line.split(":", 1)[1].strip()
                if value and value not in {"unknown", "unversioned", "replace-with-release-version"}:
                    versions.add(value)
    return versions


def evaluate_recovery(texts):
    checks = {}
    failed = []
    present = False
    for text in texts:
        if text is None:
            failed.append("recovery:missing")
            continue
        try:
            data = json.loads(text)
        except (TypeError, ValueError):
            failed.append("recovery:invalid")
            continue
        if not isinstance(data, dict):
            failed.append("recovery:invalid")
            continue
        present = True
        if data.get("outcome") != "passed":
            failed.append("recovery:outcome")
        observed = data.get("checks")
        if not isinstance(observed, dict) or not observed:
            failed.append("recovery:checks")
            continue
        for name, value in observed.items():
            checks[name] = value is True
            if value is not True:
                failed.append(f"recovery:{name}")
        for section in ("recovery_point", "restoration"):
            value = data.get(section)
            if isinstance(value, dict) and value.get("met") is False:
                failed.append(f"recovery:{section}")
    passed = present and bool(checks) and not failed
    return checks, passed, failed


def upgrade_reports(paths):
    reports = []
    failed = []
    for path in paths:
        text = read_text(path)
        if text is None:
            failed.append("upgrade:missing")
            continue
        try:
            value = json.loads(text)
        except (TypeError, ValueError):
            failed.append("upgrade:invalid")
            continue
        if isinstance(value, list):
            reports.extend(item for item in value if isinstance(item, dict))
        elif isinstance(value, dict) and any(key in value for key in UPGRADE_KINDS):
            environment = value.get("environment")
            for key in UPGRADE_KINDS:
                item = value.get(key)
                if isinstance(item, dict):
                    if "environment" not in item and isinstance(environment, str):
                        item = {**item, "environment": environment}
                    reports.append(item)
        elif isinstance(value, dict):
            reports.append(value)
        else:
            failed.append("upgrade:invalid")
    return reports, failed


def classify(reports):
    selected = {}
    for report in reports:
        outcome = report.get("outcome")
        failed_checks = report.get("failed_checks")
        if outcome == "deployed" and "migration_compatibility" in report:
            selected["upgrade"] = report
        elif outcome == "rolled_back" and report.get("rollback_compatibility") == "compatible":
            selected["compatible_rollback"] = report
        elif (
            outcome == "blocked"
            and isinstance(failed_checks, list)
            and failed_checks == ["rollback_compatibility"]
        ):
            selected["incompatible_rollback"] = report
    return selected


def images_match(left, right):
    return (
        isinstance(left, dict)
        and isinstance(right, dict)
        and left.get("image") == right["image"]
        and left.get("release") == right.get("release")
    )


def evaluate_upgrade(reports, initial_failed):
    failed = list(initial_failed)
    selected = classify(reports)
    upgrade = selected.get("upgrade")
    compatible = selected.get("compatible_rollback")
    incompatible = selected.get("incompatible_rollback")

    upgrade_ok = upgrade is not None
    if upgrade_ok:
        recovery_point = upgrade.get("recovery_point")
        if (
            upgrade.get("environment") != "test"
            or upgrade.get("migration_compatibility") != "compatible"
            or not isinstance(recovery_point, dict)
            or recovery_point.get("state") != "verified"
            or not recovery_point.get("cutoff")
            or not recovery_point.get("release")
            or not isinstance(upgrade.get("current"), dict)
            or not isinstance(upgrade.get("candidate"), dict)
            or upgrade["current"].get("image") == upgrade["candidate"].get("image")
            or upgrade["current"].get("release") == upgrade["candidate"].get("release")
        ):
            upgrade_ok = False
    if not upgrade_ok:
        failed.append("upgrade:upgrade")

    compatible_ok = compatible is not None
    if compatible_ok and (
        compatible.get("environment") != "test"
        or not images_match(compatible.get("current"), upgrade.get("current") if upgrade else None)
        or not images_match(compatible.get("candidate"), upgrade.get("candidate") if upgrade else None)
    ):
        compatible_ok = False
    if not compatible_ok:
        failed.append("upgrade:compatible_rollback")

    incompatible_ok = (
        incompatible is not None
        and incompatible.get("environment") == "test"
        and incompatible.get("paused") is True
        and (
            upgrade is None
            or (
                images_match(incompatible.get("current"), upgrade.get("current"))
                and images_match(incompatible.get("candidate"), upgrade.get("candidate"))
            )
        )
    )
    if not incompatible_ok:
        failed.append("upgrade:incompatible_rollback")

    passed = upgrade_ok and compatible_ok and incompatible_ok and not failed
    return {
        "passed": passed,
        "upgrade": upgrade_ok,
        "compatible_rollback": compatible_ok,
        "incompatible_rollback": incompatible_ok,
    }, failed


def evaluate(args):
    launch_texts = [read_text(path) for path in args.launch]
    load_texts = [read_text(path) for path in args.load]
    launch_statuses, launch_failed = parse_results(launch_texts, LAUNCH_SCENARIOS, "launch")
    load_statuses, load_failed = parse_results(load_texts, LOAD_SCENARIOS, "load")
    recovery_checks, recovery_passed, recovery_failed = evaluate_recovery(
        [read_text(path) for path in args.recovery]
    )
    reports, upgrade_failed = upgrade_reports(args.upgrade)
    upgrade_evidence, upgrade_failed = evaluate_upgrade(reports, upgrade_failed)

    versions = versions_from(launch_texts) | versions_from(load_texts)
    version_failed = []
    if len(versions) != 1:
        version_failed.append("version")
    version = next(iter(versions)) if len(versions) == 1 else None

    failed = sorted(set(
        launch_failed + load_failed + recovery_failed + upgrade_failed + version_failed
    ))
    launch_passed = not launch_failed
    load_passed = not load_failed
    ready = (
        launch_passed
        and load_passed
        and recovery_passed
        and upgrade_evidence["passed"]
        and not failed
    )
    return {
        "decision": "ready" if ready else "blocked",
        "production_traffic": ready,
        "version": version,
        "evidence": {
            "launch": {
                "passed": launch_passed,
                "checks": {name: launch_statuses.get(name) is True for name in LAUNCH_SCENARIOS},
            },
            "load": {
                "passed": load_passed,
                "checks": {name: load_statuses.get(name) is True for name in LOAD_SCENARIOS},
            },
            "recovery": {"passed": recovery_passed, "checks": recovery_checks},
            "upgrade": upgrade_evidence,
        },
        "failed_checks": failed,
    }, ready


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for kind in ("launch", "load", "recovery", "upgrade"):
        parser.add_argument(f"--{kind}", action="append", default=[], type=Path)
    args = parser.parse_args()
    report, ready = evaluate(args)
    print(json.dumps(report, indent=2))
    return 0 if ready else 1


if __name__ == "__main__":
    sys.exit(main())
