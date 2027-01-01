import { expect, test } from "vitest";
import pg from "pg";
import { readHarnessState } from "../harness/state";
import { recoveredInvoice, recoveryCommand, recoveryCutoff, recoveryHistory, recoveryManager, recoveryUpdate } from "../harness/payment-recovery";

test("A post-backup external refund without a restored refund obligation holds the affected payment", async () => {
  const actor = "recovery-ticket08-test07";
  const payer = 92120811;
  const charge = "recovery-refund-without-work";
  await recoveryManager(actor);
  const checkout = await recoveryUpdate(payer, { kind: "callback", text: "wallet:top_up:75" });
  expect(checkout).toMatchObject({ status: 200, data: { invoice: { amount: 75 } } });
  const invoice = checkout.data.invoice.payload;
  const payment = { currency: "XTR", total_amount: 75, invoice_payload: invoice };
  expect(await recoveryUpdate(payer, { kind: "pre_checkout_query", id: "recover-unmatched-refund", ...payment }))
    .toMatchObject({ data: { ok: true } });
  expect((await recoveryUpdate(payer, { kind: "successful_payment", telegram_payment_charge_id: charge, ...payment })).status)
    .toBe(200);
  const original = recoveredInvoice(charge, payer, invoice, 75);
  await recoveryHistory([
    { id: charge, amount: -75, date: original.date, receiver: original.source },
    { ...original, date: 1798761599 },
  ]);

  const config = readHarnessState().database;
  const database = new pg.Client({ ...config, database: config.name });
  await database.connect();
  try {
    for (let i = 0; i < 2; i++) {
      const result = await recoveryCommand("reconcile_recovery", "--actor", actor, "--cutoff", recoveryCutoff);
      expect(result.code, result.stderr).toBe(0);
      expect(result.stdout).not.toContain(charge);
      expect(JSON.parse(result.stdout).decisions).toEqual(expect.arrayContaining([
        expect.objectContaining({ decision: "refund_quarantined", case_id: expect.any(Number) }),
      ]));
    }
    expect(await recoveryUpdate(payer, { kind: "callback", text: "wallet:top_up:75" }))
      .toMatchObject({ status: 409, data: { reason: "payment_recovery_pending" } });
    expect((await database.query(
      `SELECT r.amount::int,
          (SELECT count(*)::int FROM payments_paymentreconciliationcase WHERE receipt_id=r.id AND status='pending') AS cases,
          (SELECT array_agg(l.amount::int ORDER BY l.id) FROM wallet_walletledgerentry l WHERE l.customer_id=r.customer_id) AS wallet
       FROM payments_paymentreceipt r WHERE r.telegram_payment_charge_id=$1`, [charge],
    )).rows).toEqual([{ amount: 75, cases: 1, wallet: [75] }]);
  } finally {
    await recoveryHistory([]);
    await database.end();
  }
}, 30_000);
