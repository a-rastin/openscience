"""Summarize redacted disaster recovery drill observations from standard input."""

from datetime import datetime
import json
import sys


TARGET_SECONDS = 24 * 60 * 60


def main():
    observed = json.load(sys.stdin)
    refund = observed["refund"]
    checks = {
        "unresolved_refund_held": (
            refund["held"] is True and refund["before"] == refund["after"]
        ),
    }
    report = {"checks": checks}
    target_met = False
    time_fields = ("cutoff", "incident", "recovery_start", "verified_resumption")
    if all(field in observed for field in time_fields):
        cutoff, incident, start, resumed = (
            datetime.fromisoformat(observed[field]) for field in time_fields
        )
        if all(value.utcoffset() is not None for value in (cutoff, incident, start, resumed)):
            age = (incident - cutoff).total_seconds()
            outage = (resumed - incident).total_seconds()
            duration = (resumed - start).total_seconds()
            point_met = 0 <= age <= TARGET_SECONDS
            restoration_met = incident <= start <= resumed and outage <= TARGET_SECONDS
            target_met = point_met and restoration_met
            report.update(
                timeline={field: value.isoformat() for field, value in zip(
                    time_fields, (cutoff, incident, start, resumed), strict=True
                )},
                recovery_point={"age_seconds": age, "target_seconds": TARGET_SECONDS, "met": point_met},
                restoration={
                    "outage_seconds": outage, "recovery_seconds": duration,
                    "target_seconds": TARGET_SECONDS, "met": restoration_met,
                },
            )
    loss = {kind: observed.get("lost", {}).get(kind) for kind in ("records", "files")}
    checks["actual_loss_counted"] = all(type(count) is int and count >= 0 for count in loss.values())
    report["actual_loss"] = loss
    passed = target_met and all(checks.values())
    report["outcome"] = "passed" if passed else "failed"
    print(json.dumps(report, indent=2))
    return 0 if passed else 1


if __name__ == "__main__":
    sys.exit(main())
