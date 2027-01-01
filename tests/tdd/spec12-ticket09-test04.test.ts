import { writeFileSync } from "node:fs";
import { expect, test } from "vitest";
import { command, succeeded } from "../harness/backup";
import { disasterRecovery } from "../harness/disaster-recovery";

test("One recovered receiver serves only the owning member and repeats no financial effect", async () => {
  const drill = disasterRecovery();
  try {
    await drill.prepareCutover();
    const { cutoff, freshness } = drill.exerciseFreshness(drill.capture());
    drill.deleteDocument();
    await drill.settleAfterBackup();
    const restored = drill.loseSourceAndRestore();
    expect(Object.values(restored.checks)).not.toContain(false);
    const resumed = await drill.resume(cutoff);
    expect(resumed).toMatchObject({
      refund: { before: 1, after: 1, held: true },
      lostRecords: 0,
      checks: {
        premature_replay_blocked: true,
        charge_reconciled_once: true,
        completed_refund_preserved: true,
        one_receiver_progressed: true,
        retries_drained: true,
        paid_order_retrieved: true,
        other_customer_denied: true,
        deleted_download_denied: true,
      },
    });
    const evidence = String(succeeded(command(".venv/bin/python", ["deploy/recovery_drill.py"], {
      input: Buffer.from(JSON.stringify({
        cutoff, incident: restored.incident, recovery_start: restored.recoveryStart,
        verified_resumption: resumed.verifiedResumption,
        refund: resumed.refund, lost: { records: resumed.lostRecords, files: restored.lostFiles },
        records_compared: resumed.recordsCompared, freshness,
        checks: { ...restored.checks, ...resumed.checks },
      })),
    })));
    expect(JSON.parse(evidence)).toMatchObject({
      outcome: "passed", actual_loss: { records: 0, files: 1 },
      recovery_point: { met: true }, restoration: { met: true },
    });
    if (process.env.RECOVERY_DRILL_EVIDENCE) {
      writeFileSync(process.env.RECOVERY_DRILL_EVIDENCE, evidence, { mode: 0o600, flag: "wx" });
    }
  } finally {
    drill.cleanup();
  }
}, 180_000);
