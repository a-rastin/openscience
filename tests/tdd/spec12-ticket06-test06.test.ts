import { existsSync, readFileSync } from "node:fs";
import { expect, test } from "vitest";

test("Capture runs twice daily and independent off-host freshness checks alert between captures", () => {
  function unit(name: string) {
    const path = `deploy/systemd/openscience-backup-${name}`;
    expect(existsSync(path), path).toBe(true);
    return readFileSync(path, "utf8");
  }
  const capture = unit("capture.timer");
  expect(capture).toContain("OnCalendar=*-*-* 00,12:00:00 UTC");
  expect(capture).toContain("Persistent=true");
  expect(unit("capture.service")).toMatch(/^ExecStart=.*backup\.py capture /m);

  const freshness = unit("freshness.timer");
  expect(freshness).toContain("OnCalendar=*-*-* *:00,30:00 UTC");
  expect(freshness).toContain("Persistent=true");
  const check = unit("freshness.service");
  expect(check).toMatch(/^ExecStart=.*backup\.py --store \/var\/lib\/openscience-recovery\/store --keyring .* status$/m);
  expect(check).toMatch(/^OnFailure=openscience-backup-alert@/m);
  expect(unit("alert@.service")).toMatch(/^ExecStart=.*logger.*daemon\.alert/m);
});
