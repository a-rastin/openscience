import { expect, test } from "vitest";
import { command } from "../harness/backup";

test("Recovery evidence measures both targets and counts actual loss separately", () => {
  const result = command(".venv/bin/python", ["deploy/recovery_drill.py"], {
    input: Buffer.from(JSON.stringify({
      refund: { before: 1, after: 1, held: true },
      cutoff: "2027-01-01T00:00:00Z",
      incident: "2027-01-02T01:00:00Z",
      recovery_start: "2027-01-02T02:00:00Z",
      verified_resumption: "2027-01-03T00:00:00Z",
      lost: { records: 0, files: 1 },
    })),
  });
  expect(result.status, String(result.stderr)).toBe(1);
  expect(JSON.parse(String(result.stdout))).toMatchObject({
    outcome: "failed",
    recovery_point: { age_seconds: 90_000, target_seconds: 86_400, met: false },
    restoration: { outage_seconds: 82_800, recovery_seconds: 79_200, target_seconds: 86_400, met: true },
    actual_loss: { records: 0, files: 1 },
  });
});
