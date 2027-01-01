import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { command } from "../harness/backup";

const version = "release-01";
const launchEvidence = (failed = false) => `Deployment version: ${version}
${failed ? "FAIL" : "PASS"} mixed_decline_refund
  deployment_version: ${version}
  outcome: ${failed ? "failed" : "completed"}
PASS paid_delivery_membership
  deployment_version: ${version}
  outcome: completed
PASS free_revision_delivery
  deployment_version: ${version}
  outcome: completed
Launch workflows: ${failed ? "failed" : "passed"}
`;
const loadEvidence = `Deployment version: ${version}
PASS slow_upload_checkout
  deployment_version: ${version}
  outcome: completed
PASS transfer_capacity
  deployment_version: ${version}
  outcome: completed
PASS transfer_limits
  deployment_version: ${version}
  outcome: completed
PASS throttled_delivery
  deployment_version: ${version}
  outcome: completed
PASS backlog_drainage
  deployment_version: ${version}
  outcome: completed
Load scenarios: passed
`;
const recovery = {
  outcome: "passed",
  checks: { writes_paused: true, charge_reconciled_once: true },
  recovery_point: { met: true }, restoration: { met: true },
};
const current = { image: "sha256:prior", release: "test-release" };
const candidate = { image: "sha256:candidate", release: "test-candidate" };
const point = { state: "verified", cutoff: "2027-01-01T00:00:00+00:00", release: "test-release" };
const upgrade = {
  outcome: "deployed", environment: "test", migration_compatibility: "compatible",
  recovery_point: point, current, candidate,
};
const compatibleRollback = {
  outcome: "rolled_back", environment: "test", rollback_compatibility: "compatible",
  recovery_point: point, current, candidate,
};
const incompatibleRollback = {
  outcome: "blocked", environment: "test", failed_checks: ["rollback_compatibility"],
  paused: true, recovery_point: point, current, candidate,
};

test("A release decision blocks production traffic when required rehearsal evidence is missing or failed", () => {
  const directory = mkdtempSync(join(tmpdir(), "openscience-release-decision-"));
  try {
    const write = (name: string, value: string) => {
      const path = join(directory, name);
      writeFileSync(path, value);
      return path;
    };
    const evaluate = (files: Record<string, string[]>) => {
      const args = ["deploy/release_decision.py"];
      for (const [kind, paths] of Object.entries(files)) {
        for (const path of paths) args.push(`--${kind}`, path);
      }
      const result = command(".venv/bin/python", args);
      return { status: result.status, report: JSON.parse(String(result.stdout)) };
    };
    const ready = evaluate({
      launch: [write("launch-ok.txt", launchEvidence())],
      load: [write("load-ok.txt", loadEvidence)],
      recovery: [write("recovery-ok.json", JSON.stringify(recovery))],
      upgrade: [
        write("upgrade.json", JSON.stringify(upgrade)),
        write("rollback-ok.json", JSON.stringify(compatibleRollback)),
        write("rollback-incompatible.json", JSON.stringify(incompatibleRollback)),
      ],
    });
    expect(ready.status).toBe(0);
    expect(ready.report).toMatchObject({
      decision: "ready",
      production_traffic: true,
      version,
      failed_checks: [],
      evidence: {
        launch: { passed: true }, load: { passed: true },
        recovery: { passed: true }, upgrade: { passed: true },
      },
    });

    const blocked = evaluate({
      launch: [write("launch-failed.txt", launchEvidence(true))],
      load: [write("load-failed.txt", loadEvidence.replace("Load scenarios: passed", "Load scenarios: failed")
        .replace("PASS backlog_drainage", "FAIL backlog_drainage"))],
      recovery: [write("recovery-failed.json", JSON.stringify({
        ...recovery, outcome: "failed", checks: { ...recovery.checks, charge_reconciled_once: false },
      }))],
      upgrade: [
        write("upgrade-only.json", JSON.stringify(upgrade)),
        write("rollback-paused-failed.json", JSON.stringify({
          ...incompatibleRollback, paused: false,
        })),
      ],
    });
    expect(blocked.status).toBe(1);
    expect(blocked.report).toMatchObject({
      decision: "blocked",
      production_traffic: false,
      failed_checks: expect.arrayContaining([
        "launch:mixed_decline_refund",
        "load:backlog_drainage",
        "recovery:charge_reconciled_once",
        "upgrade:compatible_rollback",
        "upgrade:incompatible_rollback",
      ]),
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
