import { expect, test } from "vitest";
import { releaseFixture } from "../harness/release";
import { readHarnessState } from "../harness/state";

test("An incompatible rollback pauses the deployment, restores and reconciles before resuming the old image", async () => {
  const state = readHarnessState();
  const control = await fetch(`${state.telegramApiBaseUrl}/__control/telegram`, {
    method: "PUT", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ mode: "success", starTransactions: [] }),
  });
  expect(control.ok).toBe(true);
  const drill = await releaseFixture({ incompatibleSchema: true });
  try {
    const recovery = drill.capture();
    expect(drill.sql("SELECT count(*) FROM information_schema.columns WHERE table_name='catalog_rate' AND column_name='base_price'")).toBe("1");

    const upgrade = await drill.release();
    expect(upgrade.status, upgrade.stderr).toBe(0);
    expect(upgrade.report).toMatchObject({ outcome: "deployed" });
    expect(drill.sql("SELECT count(*) FROM information_schema.columns WHERE table_name='catalog_rate' AND column_name='base_price_v2'")).toBe("1");
    expect(drill.appImages()).toEqual(Array(4).fill(upgrade.report.candidate.image));

    const attempted = await drill.release("rollback", "incompatible");
    expect(attempted.status, attempted.stderr).toBe(1);
    expect(attempted.report).toMatchObject({
      outcome: "blocked",
      failed_checks: ["rollback_compatibility"],
      paused: true,
    });
    for (const service of ["django", "poller", "dispatcher", "worker"]) {
      expect(drill.running(service)).toBe("");
    }
    expect(drill.appImages()).toEqual([]);
    expect(drill.sql("SELECT count(*) FROM information_schema.columns WHERE table_name='catalog_rate' AND column_name='base_price_v2'")).toBe("1");

    const resumed = await drill.restoreAndResume(recovery.cutoff);
    expect(resumed.reconciled).toMatchObject({ history_complete: true });
    expect(resumed.replayed).toMatchObject({ inbox_remaining: 0 });
    expect(drill.sql("SELECT count(*) FROM information_schema.columns WHERE table_name='catalog_rate' AND column_name='base_price'")).toBe("1");
    expect(drill.sql("SELECT count(*) FROM information_schema.columns WHERE table_name='catalog_rate' AND column_name='base_price_v2'")).toBe("0");
    expect(drill.sql("SELECT to_regclass('release_rehearsal')")).toBe("");
    expect(drill.running("poller")).not.toBe("");
    expect(drill.appImages()).toEqual(Array(4).fill(upgrade.report.current.image));
    expect(await drill.orderDetail()).toMatchObject({ status: 200, body: { order: { reference: "release-order" } } });
    await expect.poll(() => {
      try { return drill.manage("deployment_health"); } catch { return ""; }
    }, { timeout: 30_000 }).toContain("Deployment health: healthy");
    const health = drill.manage("deployment_health");
    for (const check of ["postgres", "poller", "dispatch", "worker", "storage_temporary", "storage_persistent"]) {
      expect(health).toMatch(new RegExp(`PASS ${check} (?:ok|idle)`));
    }
    expect(drill.sql("SELECT count(*) FROM catalog_rate WHERE base_price=710")).toBe("1");
  } finally {
    await drill.cleanup();
  }
}, 240_000);
