import { expect, test } from "vitest";
import pg from "pg";
import { readHarnessState } from "../harness/state";
import { recoveredInvoice, recoveryCommand, recoveryCutoff, recoveryHistory, recoveryManager } from "../harness/payment-recovery";

test("An overlapping Stars page keeps the recovery unresolved without applying partial evidence", async () => {
  const actor = "recovery-ticket08-test03";
  const charge = recoveredInvoice("shifted-page-charge", 92120805, "shifted-page-invoice", 75);
  await recoveryManager(actor);
  await recoveryHistory([
    ...Array.from({ length: 99 }, (_, i) => ({ id: `preceding-${i}`, date: charge.date, amount: -1, receiver: { type: "fragment" } })),
    charge,
    charge,
  ]);
  const config = readHarnessState().database;
  const database = new pg.Client({ ...config, database: config.name });
  await database.connect();
  try {
    const result = await recoveryCommand("reconcile_recovery", "--actor", actor, "--cutoff", recoveryCutoff);
    expect(result.code, result.stdout).toBe(1);
    expect(result.stderr).toContain("Telegram Stars history unresolved");
    expect((await database.query(
      "SELECT id FROM payments_paymentreconciliationcase WHERE telegram_payment_charge_id=$1", [charge.id],
    )).rows).toEqual([]);
    expect((await database.query(
      "SELECT after FROM audit_manageraction WHERE operation='reconcile_recovery' ORDER BY id DESC LIMIT 1",
    )).rows[0].after).toMatchObject({ history_complete: false });
  } finally {
    await recoveryHistory([]);
    await database.end();
  }
}, 30_000);
