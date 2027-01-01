import { expect, test } from "vitest";
import { command } from "../harness/backup";

test("Meeting both recovery targets cannot pass a drill without verified cutover and alert rerun", () => {
  const result = command(".venv/bin/python", ["deploy/recovery_drill.py"], {
    input: Buffer.from(JSON.stringify({
      refund: { before: 1, after: 1, held: true },
      cutoff: "2027-01-01T00:00:00Z",
      incident: "2027-01-01T01:00:00Z",
      recovery_start: "2027-01-01T01:01:00Z",
      verified_resumption: "2027-01-01T01:03:00Z",
      lost: { records: 0, files: 1 },
      freshness: { warning_exit: 1, stale_exit: 1, rerun_exit: 1 },
    })),
  });
  expect(result.status, String(result.stderr)).toBe(1);
  expect(JSON.parse(String(result.stdout))).toMatchObject({
    outcome: "failed",
    recovery_point: { met: true },
    restoration: { met: true },
    checks: { one_receiver_progressed: false, freshness_alert_rerun: false },
  });
});
