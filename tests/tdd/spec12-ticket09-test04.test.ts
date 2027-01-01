import { expect, test } from "vitest";
import { disasterRecovery } from "../harness/disaster-recovery";

test("One recovered receiver serves only the owning member and repeats no financial effect", async () => {
  const drill = disasterRecovery();
  try {
    await drill.prepareCutover();
    const cutoff = drill.capture();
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
  } finally {
    drill.cleanup();
  }
}, 150_000);
