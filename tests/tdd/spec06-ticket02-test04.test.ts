import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("A fully credit-funded Deposit settles directly with one spend and no invoice or charge receipt across retries", async () => {
  const state = readHarnessState();
  const senderId = "962401";
  const reference = "opaque-order-962401";

  const control = async (method: string, body?: unknown) => {
    const response = await fetch(`${state.telegramApiBaseUrl}/__control`, {
      method,
      headers:
        body === undefined
          ? undefined
          : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    expect(response.status).toBe(200);
    return response.json();
  };

  const sendUpdate = async (
    body: Record<string, unknown>,
    updateId?: number,
    retryKey?: string,
  ) => {
    const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${state.botApiToken}`,
        "Content-Type": "application/json",
        "X-Telegram-Sender-Id": senderId,
        ...(retryKey === undefined ? {} : { "Idempotency-Key": retryKey }),
      },
      body: JSON.stringify({
        display_name: `مشتری ${senderId}`,
        chat_type: "private",
        ...body,
        ...(updateId === undefined ? {} : { update_id: updateId }),
      }),
    });
    return { status: response.status, body: await response.json() };
  };

  const client = new pg.Client({
    host: state.database.host,
    port: state.database.port,
    database: state.database.name,
    user: state.database.user,
    password: state.database.password,
  });
  await client.connect();

  try {
    await control("PUT", { memberships: { [senderId]: { status: "member" } } });
    await sendUpdate({ kind: "message", text: "/start" });

    const customer = await client.query(
      "SELECT id::int AS id FROM access_customer WHERE telegram_id = $1",
      [senderId],
    );
    const customerId = customer.rows[0].id as number;
    const order = await client.query(
      `INSERT INTO orders_order
         (customer_id, reference, title, researcher_name, offering, state, intake_completed)
       VALUES ($1, $2, 'پروپوزال', 'پژوهشگر', 'thesis_proposal', 'awaiting_deposit', TRUE)
       RETURNING id::int AS id`,
      [customerId, reference],
    );
    const quote = await client.query(
      `INSERT INTO quotes_quote (order_id, option, total, duration)
       VALUES ($1, 'rush', 850, 3)
       RETURNING id::int AS id`,
      [order.rows[0].id],
    );
    await client.query(
      `INSERT INTO payments_paymentobligation (quote_id, kind, amount, status)
       VALUES ($1, 'deposit', 425, 'unpaid'),
              ($1, 'final_payment', 425, 'unpaid')`,
      [quote.rows[0].id],
    );
    const grant = await client.query(
      `INSERT INTO wallet_walletgrant
         (customer_id, source_reference, amount, offering_scope, created_at)
       VALUES ($1, $2, 425, '[]'::jsonb, $3)
       RETURNING id::int AS id`,
      [customerId, `discount:DIRECT425-${senderId}`, "2026-12-01T09:00:00Z"],
    );
    await client.query(
      `INSERT INTO wallet_walletledgerentry
         (customer_id, grant_id, amount, created_at)
       VALUES ($1, $2, 425, $3)`,
      [customerId, grant.rows[0].id, "2026-12-01T09:00:00Z"],
    );

    const started = await sendUpdate(
      { kind: "callback", text: `pay:deposit:${reference}` },
      9624011,
      "direct-962401-a",
    );
    expect(started.status).toBe(200);
    expect(started.body).toMatchObject({ view: "order_detail" });
    expect(String(started.body.message)).toContain("در انتظار بررسی");
    expect(started.body.invoice).toBeUndefined();

    const assertSettled = async () => {
      const attempt = await client.query(
        `SELECT att.status, att.invoice_payload, att.credit_applied,
                att.external_amount
         FROM payments_paymentattempt att
         JOIN payments_paymentobligation ob ON ob.id = att.obligation_id
         JOIN quotes_quote q ON q.id = ob.quote_id
         JOIN orders_order ord ON ord.id = q.order_id
         WHERE ord.reference = $1`,
        [reference],
      );
      expect(attempt.rows).toEqual([
        {
          status: "settled",
          invoice_payload: null,
          credit_applied: 425,
          external_amount: 0,
        },
      ]);
      const orderRows = await client.query(
        `SELECT state FROM orders_order WHERE reference = $1`,
        [reference],
      );
      expect(orderRows.rows).toEqual([{ state: "awaiting_review" }]);
      const obligations = await client.query(
        `SELECT kind, status FROM payments_paymentobligation
         WHERE quote_id = $1 ORDER BY kind`,
        [quote.rows[0].id],
      );
      expect(obligations.rows).toEqual([
        { kind: "deposit", status: "paid" },
        { kind: "final_payment", status: "unpaid" },
      ]);
      const allocations = await client.query(
        `SELECT amount, status FROM wallet_walletallocation
         WHERE attempt_reference = (
           SELECT reference FROM payments_paymentattempt
           WHERE obligation_id = (
             SELECT id FROM payments_paymentobligation
             WHERE quote_id = $1 AND kind = 'deposit'
           )
         )`,
        [quote.rows[0].id],
      );
      expect(allocations.rows).toEqual([{ amount: 425, status: "spent" }]);
      const ledger = await client.query(
        `SELECT amount FROM wallet_walletledgerentry
         WHERE customer_id = $1 ORDER BY id`,
        [customerId],
      );
      expect(ledger.rows.map((row) => row.amount)).toEqual([425, -425]);
      const receipts = await client.query(
        `SELECT count(*)::int AS count FROM payments_paymentreceipt
         WHERE customer_id = $1`,
        [customerId],
      );
      expect(receipts.rows).toEqual([{ count: 0 }]);
      const cutoff = await client.query(
        `SELECT first_deposit_settled_at FROM access_customer WHERE id = $1`,
        [customerId],
      );
      expect(cutoff.rows[0].first_deposit_settled_at).not.toBeNull();
    };

    await assertSettled();

    const retried = await sendUpdate(
      { kind: "callback", text: `pay:deposit:${reference}` },
      9624012,
      "direct-962401-b",
    );
    expect(retried.status).toBe(200);
    expect(retried.body).toMatchObject({ view: "order_detail" });
    expect(retried.body.invoice).toBeUndefined();
    await assertSettled();

    const attempts = await client.query(
      `SELECT count(*)::int AS count FROM payments_paymentattempt
       WHERE customer_id = $1`,
      [customerId],
    );
    expect(attempts.rows).toEqual([{ count: 1 }]);
  } finally {
    await client.end();
  }
}, 30_000);
