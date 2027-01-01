"""Summarize redacted disaster recovery drill observations from standard input."""

from datetime import datetime
import json
import sys


TARGET_SECONDS = 24 * 60 * 60
VERIFICATIONS = (
    "writes_paused", "polling_paused", "outbound_paused", "deletion_enforced",
    "intact_hash_verified", "gap_flagged", "quote_splits_verified", "wallet_baseline_verified",
    "premature_replay_blocked", "charge_reconciled_once", "completed_refund_preserved",
    "one_receiver_progressed", "retries_drained", "paid_order_retrieved",
    "other_customer_denied", "deleted_download_denied",
)
FRESHNESS_EXPECTED = {
    "warning_exit": 1, "warning_age_seconds": 20 * 3600,
    "stale_exit": 1, "stale_age_seconds": TARGET_SECONDS,
    "rerun_exit": 0,
}


def count(value):
    return value if type(value) is int and value >= 0 else None


def main():
    observed = json.load(sys.stdin)
    refund = observed.get("refund", {})
    verification = observed.get("checks", {})
    checks = {key: verification.get(key) is True for key in VERIFICATIONS}
    refund_counts = {key: count(refund.get(key)) for key in ("before", "after")}
    checks["unresolved_refund_held"] = (
        refund.get("held") is True
        and refund_counts["before"] is not None
        and refund_counts["before"] == refund_counts["after"]
    )
    probes = observed.get("freshness", {})
    freshness = {key: count(probes.get(key)) for key in FRESHNESS_EXPECTED}
    checks["freshness_alert_rerun"] = (
        freshness == FRESHNESS_EXPECTED
        and probes.get("alert_route_verified") is True
        and probes.get("new_cutoff_verified") is True
    )
    report = {
        "checks": checks,
        "refund_sends": refund_counts,
        "freshness": freshness,
    }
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
    loss = {kind: count(observed.get("lost", {}).get(kind)) for kind in ("records", "files")}
    compared = count(observed.get("records_compared"))
    checks["actual_loss_counted"] = (
        compared is not None and loss["records"] is not None and loss["files"] is not None
        and 0 <= loss["records"] <= compared and compared > 0
    )
    report["actual_loss"] = loss
    report["records_compared"] = compared
    passed = target_met and all(checks.values())
    report["outcome"] = "passed" if passed else "failed"
    print(json.dumps(report, indent=2))
    return 0 if passed else 1


if __name__ == "__main__":
    sys.exit(main())
