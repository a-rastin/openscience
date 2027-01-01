import { expect, test } from "vitest";
import { releaseFixture } from "../harness/release";

test("A compatible migration rolls app images and hands a pending Telegram update to one receiver", async () => {
  const drill = await releaseFixture();
  try {
    const oldPoller = drill.running("poller");
    const recovery = drill.capture();
    await drill.stageHandover();

    const result = await drill.release();
    expect(result.status, result.stderr).toBe(0);
    expect(result.report).toMatchObject({
      outcome: "deployed",
      current: { release: "test-release", image: expect.stringMatching(/^sha256:/) },
      candidate: { release: "test-candidate", image: expect.stringMatching(/^sha256:/) },
      migration_compatibility: "compatible",
      recovery_point: { cutoff: recovery.cutoff, release: "test-release" },
    });
    expect(drill.sql("SELECT to_regclass('release_rehearsal')")).toBe("release_rehearsal");
    expect(drill.running("poller")).not.toBe(oldPoller);
    await expect.poll(() => drill.observe().acknowledged, { timeout: 20_000 }).toBe(true);
    expect(drill.observe()).toMatchObject({
      activity: ["prior_poll_opened", "prior_poll_closed", "handover_update_returned"],
      maxActive: 1,
    });
    expect(drill.sql(`SELECT count(*) FROM access_updateinbox WHERE update_id=${drill.updateId} AND completed_at IS NOT NULL`)).toBe("1");
    expect(drill.sql("SELECT count(*) FROM payments_paymentreceipt WHERE telegram_payment_charge_id='release-charge'")).toBe("1");
  } finally {
    await drill.cleanup();
  }
}, 180_000);
