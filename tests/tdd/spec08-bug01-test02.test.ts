import pg from "pg";
import { expect, test } from "vitest";
import {
  createManagerSession,
  fetchAdminPage,
  postAdminForm,
} from "../harness/admin";
import { runOutbox } from "../harness/outbox";
import { readHarnessState } from "../harness/state";

test("An uncertain refund recovers through the production dispatcher after verification backoff", async () => {
  const state = readHarnessState();
  const client = new pg.Client({
    ...state.database,
    database: state.database.name,
  });
  await client.connect();
  try {
    const sender = "980611";
    const reference = "decline-dispatched-recovery-980611";
    const chargeId = "charge-dispatched-recovery-980611";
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
    const clearQueue = async () => {
      const response = await fetch(
        `${state.telegramApiBaseUrl}/__control/queue`,
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ clear: true }),
        },
      );
      expect(response.status).toBe(200);
    };
    const controlState = async () =>
      (await fetch(`${state.telegramApiBaseUrl}/__control`)).json();
    const dispatch = async () => {
      const result = await runOutbox([
        "dispatch",
        "--queue-url",
        `${state.telegramApiBaseUrl}/__valkey/enqueue`,
        "--lease-seconds",
        "60",
      ]);
      expect(result.code, result.stderr).toBe(0);
      return await controlState();
    };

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
       VALUES ($1, $2, 'Dispatched recovery thesis', 'Researcher', 'thesis', 'awaiting_deposit', TRUE)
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
      [customerId, `discount:dispatched-${sender}`],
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
    const payment = {
      currency: "XTR",
      total_amount: 325,
      invoice_payload: started.body.invoice.payload,
    };
    expect(
      (
        await update({
          kind: "pre_checkout_query",
          id: `pre-${sender}`,
          ...payment,
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await update({
          kind: "successful_payment",
          telegram_payment_charge_id: chargeId,
          ...payment,
        })
      ).status,
    ).toBe(200);

    await setClock(fixedNow);
    const session = await createManagerSession("dispatched-refund-manager-980611");
    const declinePath = `/admin/orders/order/${orderId}/decline/`;
    const declinePage = await fetchAdminPage(state, declinePath, session);
    const declined = await postAdminForm(
      state,
      declinePath,
      session,
      declinePage,
      {
        expected_version: "1",
        correlation_key: "decline-dispatched-recovery-980611",
      },
    );
    expect(declined.status).toBe(302);
    await clearQueue();
    const initialQueue = await dispatch();
    expect(initialQueue.queue).toEqual([{ work_id: expect.any(Number) }]);
    const workId = initialQueue.queue[0].work_id as number;

    await setTelegram({ mode: "drop_after_act" });
    const timedOut = await runOutbox([
      "worker",
      "--work-id",
      String(workId),
    ]);
    expect(timedOut.code, timedOut.stderr).toBe(0);
    const afterTimeout = await client.query(
      `SELECT status, next_retry_at FROM outbox_outboxwork WHERE id = $1`,
      [workId],
    );
    expect(afterTimeout.rows[0].status).toBe("uncertain");
    expect(new Date(afterTimeout.rows[0].next_retry_at).toISOString()).toBe(
      "2027-01-01T15:00:05.000Z",
    );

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
    await clearQueue();
    await setClock("2027-01-01T15:00:04Z");
    expect((await dispatch()).queue).toEqual([]);
    await setClock("2027-01-01T15:00:05Z");
    const dueQueue = await dispatch();
    expect(dueQueue.queue).toEqual([{ work_id: workId }]);
    const queuedId = dueQueue.queue[0].work_id as number;
    const reconciled = await runOutbox([
      "worker",
      "--work-id",
      String(queuedId),
    ]);
    expect(reconciled.code, reconciled.stderr).toBe(0);

    const telegram = await controlState();
    expect(telegram.refunds).toEqual([
      { userId: sender, telegramPaymentChargeId: chargeId },
    ]);
    expect(telegram.starTransactionCalls).toBe(1);
    const completed = await client.query(
      `SELECT status, completed_at, verification_attempt_count
       FROM outbox_outboxwork WHERE id = $1`,
      [workId],
    );
    expect(completed.rows[0].status).toBe("completed");
    expect(completed.rows[0].completed_at).not.toBeNull();
    expect(completed.rows[0].verification_attempt_count).toBe(0);
    const obligation = await client.query(
      `SELECT status FROM payments_paymentobligation
       WHERE quote_id = $1 AND kind = 'deposit'`,
      [quote.rows[0].id],
    );
    expect(obligation.rows[0].status).toBe("refunded");
  } finally {
    await client.end();
  }
}, 30_000);
