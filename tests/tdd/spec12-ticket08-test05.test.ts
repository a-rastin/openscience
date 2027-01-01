import { expect, test } from "vitest";
import pg from "pg";
import { readHarnessState } from "../harness/state";
import { recoveredInvoice, recoveryCommand, recoveryCutoff, recoveryHistory, recoveryManager, recoveryUpdate } from "../harness/payment-recovery";

test("A conflicting Stars charge stays quarantined when earlier Checkout and successful payment updates are replayed", async () => {
  const actor = "recovery-ticket08-test05";
  const payer = 92120808;
  const checkoutId = 921208080;
  const approvalId = checkoutId + 1;
  const charge = "recovery-amount-conflict";
  const checkout = { kind: "callback", text: "wallet:top_up:75" };
  await recoveryManager(actor);
  const initial = await recoveryUpdate(payer, checkout, checkoutId);
  expect(initial).toMatchObject({ status: 200, data: { invoice: { amount: 75 } } });
  const invoice = initial.data.invoice.payload;
  const payment = { invoice_payload: invoice, currency: "XTR", total_amount: 75 };
  const approval = { kind: "pre_checkout_query", id: "conflict-pre", ...payment };
  expect(await recoveryUpdate(payer, approval, approvalId)).toMatchObject({ data: { ok: true } });
  await recoveryHistory([recoveredInvoice(charge, payer, invoice, 70)]);
  const config = readHarnessState().database;
  const database = new pg.Client({ ...config, database: config.name });
  await database.connect();
  try {
    const result = await recoveryCommand("reconcile_recovery", "--actor", actor, "--cutoff", recoveryCutoff);
    expect(result.code, result.stderr).toBe(0);
    expect(await recoveryUpdate(payer, checkout, checkoutId))
      .toMatchObject({ status: 409, data: { reason: "payment_recovery_pending" } });
    expect(await recoveryUpdate(payer, approval, approvalId))
      .toMatchObject({ data: { ok: false, reason: "payment_recovery_pending" } });
    const paymentUpdate = { kind: "successful_payment", telegram_payment_charge_id: charge, ...payment };
    for (let i = 0; i < 2; i++) {
      expect((await recoveryUpdate(payer, paymentUpdate, approvalId + 1)).status).toBe(200);
    }
    expect((await database.query(
      `SELECT (SELECT count(*)::int FROM payments_paymentreceipt WHERE telegram_payment_charge_id=$1) AS receipts,
         (SELECT count(*)::int FROM payments_paymentreconciliationcase WHERE telegram_payment_charge_id=$1
          AND reason='recovery_charge_conflict' AND status='pending') AS held,
         (SELECT count(*)::int FROM payments_paymentevent WHERE telegram_payment_charge_id=$1 AND total_amount=75) AS events`, [charge],
    )).rows).toEqual([{ receipts: 0, held: 1, events: 1 }]);
  } finally {
    await recoveryHistory([]);
    await database.end();
  }
}, 30_000);
