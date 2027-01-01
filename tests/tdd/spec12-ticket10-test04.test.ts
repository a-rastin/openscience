import { expect, test } from "vitest";
import { releaseFixture } from "../harness/release";

test("A failed Order check rolls back the image while retaining schema, Manager pricing and one refund", async () => {
  const drill = await releaseFixture({ breakOrderLookup: true });
  try {
    const order = { status: 200, body: { order: { reference: "release-order" } } };
    const refund = () => drill.sql("SELECT status || ':' || attempt_count FROM outbox_outboxwork WHERE work_type='refund'");
    const health = () => {
      const report = drill.manage("deployment_health");
      for (const check of ["postgres", "poller", "dispatch", "worker", "storage_temporary", "storage_persistent"]) {
        expect(report).toMatch(new RegExp(`PASS ${check} (?:ok|idle)`));
      }
      expect(drill.sql("SELECT count(*) FROM catalog_rate WHERE base_price=710")).toBe("1");
    };
    expect(await drill.orderDetail()).toMatchObject(order);
    drill.queueRefund();
    expect(refund()).toBe("pending:0");
    drill.capture();

    const upgrade = await drill.release();
    expect(upgrade.report, upgrade.stderr).toMatchObject({ outcome: "deployed" });
    expect(await drill.orderDetail()).toMatchObject({ status: 404 });
    const polls = drill.observe().polls;
    drill.sql("UPDATE outbox_outboxwork SET next_retry_at=now() WHERE work_type='refund'");
    await expect.poll(refund, { timeout: 20_000 }).toBe("completed:1");
    await expect.poll(() => drill.observe().polls, { timeout: 10_000 }).toBeGreaterThan(polls);
    expect(drill.observe().refunds).toBe(1);
    health();

    const failedPoller = drill.running("poller");
    const rollback = await drill.release("rollback");
    expect(rollback.status, rollback.stderr).toBe(0);
    expect(rollback.report).toMatchObject({
      outcome: "rolled_back", rollback_compatibility: "compatible",
      current: upgrade.report.current, candidate: upgrade.report.candidate,
    });
    expect(drill.running("poller")).not.toBe(failedPoller);
    expect(drill.sql("SELECT to_regclass('release_rehearsal')")).toBe("release_rehearsal");
    expect(await drill.orderDetail()).toMatchObject(order);
    health();
    const work = drill.sql("SELECT id FROM outbox_outboxwork WHERE work_type='refund'");
    drill.manage("shell", "-c", `from outbox.tasks import process_outbox; process_outbox.delay(${work})`);
    await expect.poll(() => String(drill.compose("logs", "--no-color", "worker").stdout),
      { timeout: 20_000 }).toMatch(/Task outbox\.process\[.+\] succeeded/);
    expect(refund()).toBe("completed:1");
    expect(drill.observe().refunds).toBe(1);
  } finally {
    await drill.cleanup();
  }
}, 180_000);
