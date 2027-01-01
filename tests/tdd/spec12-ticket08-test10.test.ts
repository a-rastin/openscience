import { expect, test } from "vitest";
import pg from "pg";
import { readHarnessState } from "../harness/state";
import { runOutbox } from "../harness/outbox";
import { reportCustomer, reportDepositOrder } from "../harness/reports";
import { recoveredInvoice, recoveryCommand, recoveryCutoff, recoveryHistory, recoveryManager, recoveryUpdate } from "../harness/payment-recovery";

test("A refund queued after recovery cannot send against a quarantined charge", async () => {
  const actor = "recovery-ticket08-test10";
  const payer = 92120814;
  const order = "recovery-declined-after-restart";
  const charge = "recovery-disputed-deposit";
  const state = readHarnessState();
  await recoveryManager(actor);
  const database = new pg.Client({ ...state.database, database: state.database.name });
  await database.connect();
  try {
    await reportDepositOrder(database, await reportCustomer(database, payer), order);
    const checkout = await recoveryUpdate(payer, { kind: "callback", text: `pay:deposit:${order}` });
    expect(checkout).toMatchObject({ status: 200, data: { invoice: { amount: 425 } } });
    const invoice = checkout.data.invoice.payload;
    const payment = { currency: "XTR", total_amount: 425, invoice_payload: invoice };
    expect(await recoveryUpdate(payer, { kind: "pre_checkout_query", id: "recovery-refund-hold", ...payment }))
      .toMatchObject({ data: { ok: true } });
    expect((await recoveryUpdate(payer, { kind: "successful_payment", telegram_payment_charge_id: charge, ...payment })).status)
      .toBe(200);
    await recoveryHistory([recoveredInvoice(charge, payer, invoice, 424)]);
    const reconciled = await recoveryCommand("reconcile_recovery", "--actor", actor, "--cutoff", recoveryCutoff);
    expect(reconciled.code, reconciled.stderr).toBe(0);
    const declined = await recoveryCommand("shell", "-c", `
from django.contrib.auth import get_user_model
from orders.models import Order
from orders.services import decline_order
order = Order.objects.get(reference="${order}")
decline_order(order.pk, reviewed_version=order.version, correlation_key="decline-after-recovery",
    actor=get_user_model().objects.get(username="${actor}"))
`);
    expect(declined.code, declined.stderr).toBe(0);
    const work = (await database.query(
      "SELECT id FROM outbox_outboxwork WHERE work_type='refund' AND payload->>'order_reference'=$1", [order],
    )).rows[0].id;
    const replay = await runOutbox(["worker", "--work-id", String(work)]);
    expect(replay.code, replay.stderr).toBe(0);
    expect(JSON.parse(replay.stdout)).toMatchObject({ status: "uncertain", completed: false });
    const observed = await (await fetch(`${state.telegramApiBaseUrl}/__control`)).json();
    expect(observed.refunds.filter((refund: { telegramPaymentChargeId: string }) => refund.telegramPaymentChargeId === charge))
      .toEqual([]);
  } finally {
    await recoveryHistory([]);
    await database.end();
  }
}, 30_000);
