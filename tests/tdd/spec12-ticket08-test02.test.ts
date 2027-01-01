import { expect, test } from "vitest";
import pg from "pg";
import { readHarnessState } from "../harness/state";
import { recoveredInvoice, recoveryCommand, recoveryCutoff, recoveryHistory, recoveryManager, recoveryUpdate } from "../harness/payment-recovery";

test("A verified Final Payment on a later Stars page settles with one Wallet debit and Referral Reward", async () => {
  const actor = "recovery-ticket08-test02";
  const payer = 92120803;
  const reference = "recover-final-08";
  const charge = "recover-final-charge-08";
  await recoveryManager(actor);
  const seed = await recoveryCommand("shell", "-c", `
from access.models import Customer
from orders.models import Order, FileReference
from payments.models import PaymentObligation
from quotes.models import Quote
from referrals.models import Invitation
from wallet.services import grant_credit

payer = Customer.objects.create(telegram_id=${payer})
inviter = Customer.objects.create(telegram_id=${payer + 1})
Invitation.objects.create(inviter=inviter, invited=payer)
grant_credit(payer, source_reference="recover-final-credit", amount=25, offering_scope=[])
order = Order.objects.create(customer=payer, reference="${reference}", offering="thesis_proposal",
    state="ready_for_final_payment", intake_completed=True)
quote = Quote.objects.create(order=order, option="rush", total=200, duration=3)
PaymentObligation.objects.create(quote=quote, kind="deposit", amount=100, status="paid")
PaymentObligation.objects.create(quote=quote, kind="final_payment", amount=100)
FileReference.objects.create(order=order, reference="recover-final-archive", purpose="archive",
    storage_path="/private/recover-final-archive", checksum="fixture", size=10)
`);
  expect(seed.code, seed.stderr).toBe(0);
  const checkout = await recoveryUpdate(payer, { kind: "callback", text: `pay:final_payment:${reference}` });
  expect(checkout).toMatchObject({ status: 200, data: { invoice: { amount: 75 } } });
  const invoice = checkout.data.invoice.payload;
  const payment = { currency: "XTR", total_amount: 75, invoice_payload: invoice };
  expect(await recoveryUpdate(payer, { kind: "pre_checkout_query", id: "recovery-final-pre", ...payment }))
    .toMatchObject({ status: 200, data: { ok: true } });

  const config = readHarnessState().database;
  const database = new pg.Client({ ...config, database: config.name });
  await database.connect();
  await recoveryHistory([
    ...Array.from({ length: 100 }, (_, i) => ({ id: `unrelated-${i}`, date: 1798765260, amount: -1, receiver: { type: "fragment" } })),
    recoveredInvoice(charge, payer, invoice, 75),
  ]);
  try {
    const reconcile = async () => {
      const run = await recoveryCommand("reconcile_recovery", "--actor", actor, "--cutoff", recoveryCutoff);
      expect(run.code, run.stderr).toBe(0);
    };
    const effects = async () => (await database.query(
      `SELECT o.state,
          (SELECT count(*)::int FROM payments_paymentreceipt WHERE telegram_payment_charge_id=$2) AS receipts,
          (SELECT array_agg(l.amount::int ORDER BY l.id) FROM wallet_walletledgerentry l WHERE customer_id=o.customer_id) AS wallet,
          (SELECT array_agg(credits::int) FROM referrals_reward WHERE order_id=o.id) AS rewards
       FROM orders_order o WHERE reference=$1`, [reference, charge],
    )).rows[0];
    const expected = { state: "paid_awaiting_delivery", receipts: 1, wallet: [25, -25], rewards: [100] };
    await reconcile();
    expect(await effects()).toEqual(expected);
    await reconcile();
    const update = { kind: "successful_payment", telegram_payment_charge_id: charge, ...payment };
    expect((await recoveryUpdate(payer, update, 921208030)).status).toBe(200);
    expect((await recoveryUpdate(payer, update, 921208030)).status).toBe(200);
    expect(await effects()).toEqual(expected);
  } finally {
    await recoveryHistory([]);
    await database.end();
  }
}, 30_000);
