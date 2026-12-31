import pg from "pg";
import { expect, test } from "vitest";
import {
  createManagerSession,
  fetchAdminPage,
  postAdminForm,
} from "../harness/admin";
import { runOutbox } from "../harness/outbox";
import { readHarnessState } from "../harness/state";

test("A mixed Deposit timeout after Telegram applies the refund reconciles once with Manager and Customer views", async () => {
  const state = readHarnessState();
  const client = new pg.Client({
    ...state.database,
    database: state.database.name,
  });
  await client.connect();
  try {
    const sender = "980610";
    const reference = "decline-mixed-timeout-980610";
    const chargeId = "charge-mixed-timeout-980610";
    const fixedNow = "2027-01-01T15:00:00Z";

    const update = async (body: Record<string, unknown>) => {
      const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${state.botApiToken}`,
          "Content-Type": "application/json",
          "X-Telegram-Sender-Id": sender,
        },
        body: JSON.stringify({
          display_name: `Customer ${sender}`,
          chat_type: "private",
          ...body,
        }),
      });
      return { status: response.status, body: await response.json() };
    };
    const control = async (body: Record<string, unknown>) => {
      const response = await fetch(
        `${state.telegramApiBaseUrl}/__control`,
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        },
      );
      expect(response.status).toBe(200);
    };
    const setClock = async (now: string) => {
      const response = await fetch(
        `${state.telegramApiBaseUrl}/__control/clock`,
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ now }),
        },
      );
      expect(response.status).toBe(200);
    };
    const setTelegram = async (body: Record<string, unknown>) => {
      const response = await fetch(
        `${state.telegramApiBaseUrl}/__control/telegram`,
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        },
      );
      expect(response.status).toBe(200);
    };
    const controlState = async () =>
      (await fetch(`${state.telegramApiBaseUrl}/__control`)).json();

    await control({});
    expect((await update({ kind: "message", text: "/start" })).status).toBe(
      200,
    );
    const customer = await client.query(
      "SELECT id::int AS id FROM access_customer WHERE telegram_id = $1",
      [sender],
    );
    const customerId = customer.rows[0].id as number;

    const order = await client.query(
      `INSERT INTO orders_order
         (customer_id, reference, title, researcher_name, offering, state, intake_completed)
       VALUES ($1, $2, 'Mixed timeout thesis', 'Researcher', 'thesis', 'awaiting_deposit', TRUE)
       RETURNING id`,
      [customerId, reference],
    );
    const orderId = order.rows[0].id as number;
    const quote = await client.query(
      `INSERT INTO quotes_quote (order_id, option, total, duration)
       VALUES ($1, 'standard', 850, 21) RETURNING id`,
      [orderId],
    );
    await client.query(
      `INSERT INTO payments_paymentobligation (quote_id, kind, amount)
       VALUES ($1, 'deposit', 425), ($1, 'final_payment', 425)`,
      [quote.rows[0].id],
    );
    const grant = await client.query(
      `INSERT INTO wallet_walletgrant
         (customer_id, source_reference, amount, offering_scope, created_at)
       VALUES ($1, $2, 100, '["thesis"]'::jsonb, '2026-12-01T09:00:00Z')
       RETURNING id::int AS id`,
      [customerId, `discount:mixed-timeout-${sender}`],
    );
    await client.query(
      `INSERT INTO wallet_walletledgerentry
         (customer_id, grant_id, amount, created_at)
       VALUES ($1, $2, 100, '2026-12-01T09:00:00Z')`,
      [customerId, grant.rows[0].id],
    );

    const started = await update({
      kind: "callback",
      text: `pay:deposit:${reference}`,
    });
    expect(started.status).toBe(200);
    expect(started.body.funding).toMatchObject({
      amount_due: 425,
      credit_applied: 100,
      external_amount: 325,
    });
    const payment = {
      currency: "XTR",
      total_amount: 325,
      invoice_payload: started.body.invoice.payload,
    };
    const approved = await update({
      kind: "pre_checkout_query",
      id: `pre-${sender}`,
      ...payment,
    });
    expect(approved).toEqual({ status: 200, body: { ok: true } });
    const settled = await update({
      kind: "successful_payment",
      telegram_payment_charge_id: chargeId,
      ...payment,
    });
    expect(settled.status).toBe(200);

    const allocation = await client.query(
      `SELECT wa.id::int AS id, wa.amount
       FROM wallet_walletallocation wa
       JOIN payments_paymentattempt pa ON pa.reference = wa.attempt_reference
       JOIN payments_paymentobligation po ON po.id = pa.obligation_id
       JOIN quotes_quote q ON q.id = po.quote_id
       WHERE q.order_id = $1 AND wa.status = 'spent'`,
      [orderId],
    );
    expect(allocation.rows).toHaveLength(1);
    expect(allocation.rows[0].amount).toBe(100);

    await control({ memberships: { [sender]: { status: "left" } } });
    await setClock(fixedNow);
    const session = await createManagerSession("mixed-refund-manager-980610");
    const declinePath = `/admin/orders/order/${orderId}/decline/`;
    const declinePage = await fetchAdminPage(state, declinePath, session);
    const declined = await postAdminForm(
      state,
      declinePath,
      session,
      declinePage,
      {
        expected_version: "1",
        correlation_key: "decline-mixed-timeout-980610",
      },
    );
    expect(declined.status).toBe(302);

    const workRows = await client.query(
      `SELECT id::int AS id FROM outbox_outboxwork
       WHERE work_type = 'refund' AND payload->>'order_reference' = $1`,
      [reference],
    );
    expect(workRows.rows).toHaveLength(1);
    const workId = workRows.rows[0].id as number;

    await setTelegram({ mode: "drop_after_act" });
    const timedOut = await runOutbox([
      "worker",
      "--work-id",
      String(workId),
    ]);
    expect(timedOut.code, timedOut.stderr).toBe(0);

    let telegram = await controlState();
    expect(telegram.refunds).toEqual([
      { userId: sender, telegramPaymentChargeId: chargeId },
    ]);
    const afterTimeout = await client.query(
      `SELECT status, attempt_count, completed_at FROM outbox_outboxwork WHERE id = $1`,
      [workId],
    );
    expect(afterTimeout.rows[0]).toMatchObject({
      status: "uncertain",
      attempt_count: 1,
      completed_at: null,
    });
    const portionsAfterTimeout = await client.query(
      `SELECT portion_key, amount, status, evidence
       FROM outbox_refundportion WHERE work_id = $1 ORDER BY id`,
      [workId],
    );
    expect(portionsAfterTimeout.rows).toHaveLength(2);
    const walletPortion = portionsAfterTimeout.rows.find((row) =>
      String(row.portion_key).startsWith("allocation:"),
    );
    const externalPortion = portionsAfterTimeout.rows.find((row) =>
      String(row.portion_key).startsWith("receipt:"),
    );
    expect(walletPortion).toMatchObject({
      amount: 100,
      status: "completed",
      evidence: expect.objectContaining({
        state: "succeeded",
        source: "wallet_allocation",
        ledger_entry_id: expect.any(Number),
      }),
    });
    expect(externalPortion).toMatchObject({
      amount: 325,
      status: "uncertain",
      evidence: {
        state: "uncertain",
        reason: "telegram_outcome_uncertain",
      },
    });
    const reversal = await client.query(
      `SELECT id::int AS id FROM wallet_walletledgerentry
       WHERE customer_id = $1 AND allocation_id = $2 AND amount > 0`,
      [customerId, allocation.rows[0].id],
    );
    expect(reversal.rows).toHaveLength(1);

    const pendingOrderPage = await fetchAdminPage(
      state,
      `/admin/orders/order/${orderId}/change/`,
      session,
    );
    expect(pendingOrderPage.status).toBe(200);
    expect(pendingOrderPage.html).toContain("pending verification");
    expect(pendingOrderPage.html).toContain("100");
    expect(pendingOrderPage.html).toContain("325");
    expect(pendingOrderPage.html).toContain(
      `ledger_entry_id=${reversal.rows[0].id}`,
    );
    const pendingWorkPage = await fetchAdminPage(
      state,
      `/admin/outbox/outboxwork/${workId}/change/`,
      session,
    );
    expect(pendingWorkPage.status).toBe(200);
    expect(pendingWorkPage.html).toContain("pending verification");
    expect(pendingWorkPage.html).toContain("325");

    await control({ memberships: { [sender]: { status: "member" } } });
    await setClock("2027-01-01T15:05:00Z");
    const pendingCustomer = await update({
      kind: "callback",
      text: `order:${reference}`,
    });
    expect(pendingCustomer.status).toBe(200);
    expect(pendingCustomer.body.message).toContain(
      "بازپرداخت: در انتظار",
    );
    expect(pendingCustomer.body.message).toContain("325");

    await setTelegram({
      starTransactions: [
        {
          id: chargeId,
          amount: 325,
          date: 1798722000,
          source: { type: "user" },
        },
        {
          id: chargeId,
          amount: -325,
          date: 1798722060,
          receiver: { type: "user" },
        },
      ],
    });
    const reconciled = await runOutbox([
      "worker",
      "--work-id",
      String(workId),
    ]);
    expect(reconciled.code, reconciled.stderr).toBe(0);
    telegram = await controlState();
    expect(telegram.refunds).toEqual([]);
    expect(telegram.starTransactionCalls).toBe(1);

    const completedWork = await client.query(
      `SELECT status, completed_at FROM outbox_outboxwork WHERE id = $1`,
      [workId],
    );
    expect(completedWork.rows[0].status).toBe("completed");
    expect(completedWork.rows[0].completed_at).not.toBeNull();
    const portions = await client.query(
      `SELECT portion_key, amount, status, evidence
       FROM outbox_refundportion WHERE work_id = $1 ORDER BY id`,
      [workId],
    );
    const completedExternal = portions.rows.find((row) =>
      String(row.portion_key).startsWith("receipt:"),
    );
    expect(completedExternal).toMatchObject({
      amount: 325,
      status: "completed",
      evidence: {
        state: "succeeded",
        source: "telegram_receipt",
        telegram_payment_charge_id: chargeId,
        amount: 325,
        confirmation: {
          method: "get_star_transactions",
          transaction: {
            id: chargeId,
            amount: -325,
            date: 1798722060,
            receiver: { type: "user" },
          },
        },
      },
    });
    const obligations = await client.query(
      `SELECT po.kind, po.status
       FROM payments_paymentobligation po
       JOIN quotes_quote q ON q.id = po.quote_id
       WHERE q.order_id = $1 ORDER BY po.kind`,
      [orderId],
    );
    expect(obligations.rows).toEqual([
      { kind: "deposit", status: "refunded" },
      { kind: "final_payment", status: "unpaid" },
    ]);
    const reversedEntries = await client.query(
      `SELECT amount FROM wallet_walletledgerentry
       WHERE customer_id = $1 AND allocation_id = $2 AND amount > 0`,
      [customerId, allocation.rows[0].id],
    );
    expect(reversedEntries.rows).toEqual([{ amount: 100 }]);
    const fulfillment = await client.query(
      `SELECT id FROM outbox_outboxwork
       WHERE work_type = 'file_release' AND payload->>'order_reference' = $1`,
      [reference],
    );
    expect(fulfillment.rows).toEqual([]);

    const completedOrderPage = await fetchAdminPage(
      state,
      `/admin/orders/order/${orderId}/change/`,
      session,
    );
    expect(completedOrderPage.status).toBe(200);
    expect(completedOrderPage.html).toContain("completed");
    expect(completedOrderPage.html).toContain("425");
    expect(completedOrderPage.html).toContain(`charge=${chargeId}`);
    expect(completedOrderPage.html).toContain(
      `transaction=${chargeId}`,
    );
    expect(completedOrderPage.html).toContain("confirmed");
    expect(completedOrderPage.html).toContain(
      `ledger_entry_id=${reversal.rows[0].id}`,
    );
    expect(completedOrderPage.html).toContain("restored");
    const completedWorkPage = await fetchAdminPage(
      state,
      `/admin/outbox/outboxwork/${workId}/change/`,
      session,
    );
    expect(completedWorkPage.status).toBe(200);
    expect(completedWorkPage.html).toContain("completed");
    expect(completedWorkPage.html).toContain(`charge=${chargeId}`);
    expect(completedWorkPage.html).toContain(
      `transaction=${chargeId}`,
    );
    expect(completedWorkPage.html).toContain("confirmed");

    const refundedCustomer = await update({
      kind: "callback",
      text: `order:${reference}`,
    });
    expect(refundedCustomer.status).toBe(200);
    expect(refundedCustomer.body.message).toContain(
      "بازپرداخت: تکمیل‌شده",
    );
    expect(refundedCustomer.body.message).toContain("425");
    const wallet = await update({ kind: "message", text: "/wallet" });
    expect(wallet.status).toBe(200);
    expect(wallet.body).toMatchObject({
      view: "wallet",
      balance: { available: 100, allocated: 0 },
    });
  } finally {
    await client.end();
  }
}, 30_000);
