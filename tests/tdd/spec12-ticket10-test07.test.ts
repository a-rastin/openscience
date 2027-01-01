import { existsSync, readFileSync } from "node:fs";
import { expect, test } from "vitest";

test("Upgrade and rollback rehearsal runbook and release decision evidence are documented", () => {
  const operations = readFileSync("OPERATIONS.md", "utf8");
  const deployment = readFileSync("DEPLOYMENT.md", "utf8");
  const checklist = readFileSync("LAUNCH_CHECKLIST.md", "utf8");
  expect(existsSync("dev/release-rehearsal-evidence.md")).toBe(true);
  const evidence = existsSync("dev/release-rehearsal-evidence.md")
    ? readFileSync("dev/release-rehearsal-evidence.md", "utf8") : "";
  for (const term of [
    "## Rehearse upgrades and rollback",
    "deploy/release.py upgrade",
    "deploy/release.py rollback",
    "--migration-compatibility compatible",
    "--rollback-compatibility compatible",
    "--rollback-compatibility incompatible",
    "deploy/release_decision.py",
    "reconcile_recovery",
    "replay_recovery",
    "failed_checks",
    "production_traffic",
    "openscience-test",
  ]) {
    expect(operations).toContain(term);
  }
  for (const term of ["Upgrade and rollback", "release_decision.py"]) {
    expect(deployment).toContain(term);
  }
  for (const term of ["Upgrade and rollback", "release_decision.py", "Production traffic"]) {
    expect(checklist).toContain(term);
  }
  for (const term of [
    "Production traffic remains withheld",
    "rollback_compatibility",
    "reconcile_recovery",
    "replay_recovery",
    "launch",
    "load",
    "recovery",
  ]) {
    expect(evidence).toContain(term);
  }
});
