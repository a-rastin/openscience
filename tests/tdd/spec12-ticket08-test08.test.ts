import { expect, test } from "vitest";
import pg from "pg";
import { readHarnessState } from "../harness/state";
import { recoveryCommand, recoveryCommandWithEnv, recoveryCutoff, recoveryHistory, recoveryManager, recoveryUpdate } from "../harness/payment-recovery";

test("An unverified durable payment update is preserved for review without blocking later non-payment updates", async () => {
  const actor = "recovery-ticket08-test08";
  const payer = 92120812;
  const updateId = 921208120;
  const charge = "inbox-only-not-in-stars";
  await recoveryManager(actor);
  const checkout = await recoveryUpdate(payer, { kind: "callback", text: "wallet:top_up:75" });
  expect(checkout).toMatchObject({ status: 200, data: { invoice: { amount: 75 } } });
  const payment = { currency: "XTR", total_amount: 75, invoice_payload: checkout.data.invoice.payload };
  expect(await recoveryUpdate(payer, { kind: "pre_checkout_query", id: "only-inbox-pre", ...payment }))
    .toMatchObject({ data: { ok: true } });

  const config = readHarnessState().database;
  const database = new pg.Client({ ...config, database: config.name });
  await database.connect();
  const successful = { kind: "successful_payment", telegram_payment_charge_id: charge, ...payment };
  const start = { kind: "message", text: "/start" };
  try {
    await database.query(
      `INSERT INTO access_updateinbox (customer_id, sender_id, update_id, payload, created_at)
       SELECT id, telegram_id, $2::bigint, $3::jsonb, now() FROM access_customer WHERE telegram_id=$1
       UNION ALL
       SELECT id, telegram_id, $2::bigint + 1, $4::jsonb, now() FROM access_customer WHERE telegram_id=$1`,
      [payer, updateId, { chat_type: "private", ...successful }, { chat_type: "private", ...start }],
    );
    await recoveryHistory([]);
    const reconciled = await recoveryCommand("reconcile_recovery", "--actor", actor, "--cutoff", recoveryCutoff);
    expect(reconciled.code, reconciled.stderr).toBe(0);
    const replay = await recoveryCommandWithEnv({ CELERY_BROKER_URL: "memory://" },
      "replay_recovery", "--actor", actor, "--cutoff", recoveryCutoff);
    expect(replay.code, replay.stderr).toBe(0);
    expect((await database.query(
      "SELECT result_status FROM access_updateinbox WHERE update_id IN ($1::bigint, $1::bigint+1) ORDER BY update_id",
      [updateId],
    )).rows).toEqual([{ result_status: 200 }, { result_status: 200 }]);
    expect((await recoveryUpdate(payer, successful, updateId)).status).toBe(200);
    expect(await recoveryUpdate(payer, { kind: "callback", text: "wallet:top_up:75" }))
      .toMatchObject({ status: 409, data: { reason: "payment_recovery_pending" } });
    expect((await database.query(
      `SELECT (SELECT count(*)::int FROM payments_paymentevent WHERE telegram_payment_charge_id=$1) AS events,
          (SELECT count(*)::int FROM payments_paymentreceipt WHERE telegram_payment_charge_id=$1) AS receipts,
          (SELECT count(*)::int FROM payments_paymentreconciliationcase WHERE telegram_payment_charge_id=$1
           AND reason='recovery_unverified_inbox_payment' AND status='pending') AS held`, [charge],
    )).rows).toEqual([{ events: 1, receipts: 0, held: 1 }]);
  } finally {
    await database.end();
  }
}, 30_000);
