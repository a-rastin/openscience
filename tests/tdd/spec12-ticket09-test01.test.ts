import { expect, test } from "vitest";
import { command } from "../harness/backup";

test("A recovery drill fails if an unresolved refund is replayed", () => {
  const result = command(".venv/bin/python", ["deploy/recovery_drill.py"], {
    input: Buffer.from(JSON.stringify({
      refund: { before: 1, after: 2, held: true },
    })),
  });
  expect(result.status, String(result.stderr)).toBe(1);
  expect(JSON.parse(String(result.stdout))).toMatchObject({
    outcome: "failed",
    checks: { unresolved_refund_held: false },
  });
});
