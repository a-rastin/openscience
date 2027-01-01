import { expect, test } from "vitest";
import pg from "pg";
import { readHarnessState } from "../harness/state";
import { runOutbox } from "../harness/outbox";
import { recoveredInvoice, recoveryCommand, recoveryCutoff, recoveryHistory, recoveryManager, recoveryTelegram, recoveryUpdate } from "../harness/payment-recovery";

test("Refund recovery verifies Telegram evidence before retry and preserves completed Wallet portions", async () => {
  const actor = "recovery-ticket08-test04";
  const state = readHarnessState();
  const database = new pg.Client({ ...state.database, database: state.database.name });
  await database.connect();
  await recoveryManager(actor);
  const customers = [92120806, 92120807];
  const originals = [];
  const workIds = [];
  await recoveryTelegram({ mode: "drop_after_act" });
  try {
    for (const payer of customers) {
      const reference = `recover-refund-${payer}`;
      const seed = await recoveryCommand("shell", "-c", `
from access.models import Customer
from orders.models import Order
from payments.models import PaymentObligation
from quotes.models import Quote
from wallet.services import grant_credit

payer = Customer.objects.create(telegram_id=${payer})
grant_credit(payer, source_reference="${reference}", amount=25, offering_scope=[])
order = Order.objects.create(customer=payer, reference="${reference}", offering="thesis",
    state="awaiting_deposit", intake_completed=True)
quote = Quote.objects.create(order=order, option="rush", total=200, duration=3)
PaymentObligation.objects.create(quote=quote, kind="deposit", amount=100)
PaymentObligation.objects.create(quote=quote, kind="final_payment", amount=100)
`);
      expect(seed.code, seed.stderr).toBe(0);
      const checkout = await recoveryUpdate(payer, { kind: "callback", text: `pay:deposit:${reference}` });
      expect(checkout).toMatchObject({ status: 200, data: { invoice: { amount: 75 } } });
      const invoice = checkout.data.invoice.payload;
      const charge = `recover-refund-charge-${payer}`;
      const payment = { currency: "XTR", total_amount: 75, invoice_payload: invoice };
      expect(await recoveryUpdate(payer, { kind: "pre_checkout_query", id: `pre-${payer}`, ...payment }))
        .toMatchObject({ data: { ok: true } });
      expect((await recoveryUpdate(payer, { kind: "successful_payment", telegram_payment_charge_id: charge, ...payment })).status)
        .toBe(200);
      const decline = await recoveryCommand("shell", "-c", `
from django.contrib.auth import get_user_model
from orders.models import Order
from orders.services import decline_order
order = Order.objects.get(reference="${reference}")
decline_order(order.pk, reviewed_version=order.version, correlation_key="decline-${payer}",
    actor=get_user_model().objects.get(username="${actor}"))
`);
      expect(decline.code, decline.stderr).toBe(0);
      const { rows } = await database.query(
        "SELECT id::int FROM outbox_outboxwork WHERE work_type='refund' AND payload->>'order_reference'=$1", [reference],
      );
      const id = rows[0].id;
      workIds.push(id);
      const worker = await runOutbox(["worker", "--work-id", String(id)]);
      expect(worker.code, worker.stderr).toBe(0);
      expect(JSON.parse(worker.stdout)).toMatchObject({ status: "uncertain" });
      originals.push({ ...recoveredInvoice(charge, payer, invoice, 75), date: 1798761599 });
    }
    await recoveryTelegram({ mode: "ok" });
    const [confirmed, uncertain] = originals;
    const refund = (original: typeof confirmed, amount: number) => ({
      id: original.id, amount, date: 1798765200, receiver: original.source,
    });
    await recoveryHistory([refund(confirmed, -75), refund(uncertain, -70), ...originals]);
    const reconcile = async () => {
      const result = await recoveryCommand("reconcile_recovery", "--actor", actor, "--cutoff", recoveryCutoff);
      expect(result.code, result.stderr).toBe(0);
      return JSON.parse(result.stdout);
    };
    const wallet = async () => (await database.query(
      `SELECT c.telegram_id::int AS customer, array_agg(l.amount::int ORDER BY l.id) AS amounts
       FROM wallet_walletledgerentry l JOIN access_customer c ON l.customer_id=c.id
       WHERE c.telegram_id=ANY($1) GROUP BY c.telegram_id ORDER BY c.telegram_id`, [customers],
    )).rows;
    const statuses = async () => (await database.query(
      "SELECT status FROM outbox_outboxwork WHERE id=ANY($1) ORDER BY id", [workIds],
    )).rows.map((row) => row.status);
    const refunds = async () => (await (await fetch(`${state.telegramApiBaseUrl}/__control`)).json()).refunds
      .filter((row: { userId: string }) => customers.map(String).includes(row.userId)).length;
    expect(await refunds()).toBe(2);

    const report = await reconcile();
    expect(report.decisions).toEqual(expect.arrayContaining([
      expect.objectContaining({ work_id: workIds[0], decision: "refund_confirmed" }),
      expect.objectContaining({ work_id: workIds[1], decision: "refund_unresolved" }),
    ]));
    expect(await statuses()).toEqual(["completed", "uncertain"]);
    await reconcile();
    await database.query("UPDATE outbox_outboxwork SET next_retry_at=now()-interval '1 day' WHERE id=ANY($1)", [workIds]);
    for (const id of workIds) {
      const replay = await runOutbox(["worker", "--work-id", String(id)]);
      expect(replay.code, replay.stderr).toBe(0);
    }
    expect(await refunds()).toBe(2);
    expect(await wallet()).toEqual(customers.map((customer) => ({ customer, amounts: [25, -25, 25] })));
    expect(await recoveryUpdate(customers[1], { kind: "callback", text: "wallet:top_up:75" }))
      .toMatchObject({ status: 409, data: { reason: "payment_recovery_pending" } });
  } finally {
    await recoveryTelegram({ mode: "ok", starTransactions: [] });
    await database.end();
  }
}, 60_000);
