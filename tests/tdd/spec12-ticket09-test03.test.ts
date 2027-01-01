import { existsSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { disasterRecovery } from "../harness/disaster-recovery";

test("An isolated restore enforces deletions, flags a missing file and verifies the financial baseline", () => {
  const drill = disasterRecovery();
  try {
    drill.capture();
    drill.deleteDocument();
    const restored = drill.loseSourceAndRestore();
    expect(restored.checks).toEqual({
      writes_paused: true, polling_paused: true, outbound_paused: true,
      deletion_enforced: true, intact_hash_verified: true, gap_flagged: true,
      quote_splits_verified: true, wallet_baseline_verified: true,
    });
    expect(existsSync(join(drill.workspace, "documents", "deleted.zip"))).toBe(false);
    expect(restored.lostFiles).toBe(1);
  } finally {
    drill.cleanup();
  }
}, 120_000);
