import pg from "pg";
import { expect, test } from "vitest";
import { runOutbox } from "../harness/outbox";
import { readHarnessState } from "../harness/state";

test("Racing cancellation or expiry against pre-checkout approval yields one valid outcome", async () => {
  const state = readHarnessState();
  const cancelSender = "960401";
  const expireSender = "960402";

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
    sender: string,
    body: Record<string, unknown>,
    updateId?: number,
  ) => {
    const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${state.botApiToken}`,
        "Content-Type": "application/json",
        "X-Telegram-Sender-Id": sender,
      },
      body: JSON.stringify({
        display_name: `مشتری ${sender}`,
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

  const startDeposit = async (sender: string, reference: string) => {
    const customer = await client.query(
      "SELECT id::int AS id FROM access_customer WHERE telegram_id = $1",
      [sender],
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
       VALUES ($1, 'rush', 850, 3) RETURNING id::int AS id`,
      [order.rows[0].id],
    );
    await client.query(
      `INSERT INTO payments_paymentobligation (quote_id, kind, amount, status)
       VALUES ($1, 'deposit', 425, 'unpaid'), ($1, 'final_payment', 425, 'unpaid')`,
      [quote.rows[0].id],
    );
    const grant = await client.query(
      `INSERT INTO wallet_walletgrant
         (customer_id, source_reference, amount, offering_scope, created_at)
       VALUES ($1, $2, 100, '[]'::jsonb, $3)
       RETURNING id::int AS id`,
      [customerId, `discount:RACE-${sender}`, "2026-12-01T09:00:00Z"],
    );
    await client.query(
      `INSERT INTO wallet_walletledgerentry
         (customer_id, grant_id, amount, created_at)
       VALUES ($1, $2, 100, $3)`,
      [customerId, grant.rows[0].id, "2026-12-01T09:00:00Z"],
    );
    const started = await sendUpdate(sender, {
      kind: "callback",
      text: `pay:deposit:${reference}`,
    });
    expect(started.status).toBe(200);
    return {
      customerId,
      attemptReference: started.body.attempt.reference as string,
      payload: started.body.invoice.payload as string,
    };
  };

  try {
    await control("PUT", {
      memberships: {
        [cancelSender]: { status: "member" },
        [expireSender]: { status: "member" },
      },
    });
    await sendUpdate(cancelSender, { kind: "message", text: "/start" });
    await sendUpdate(expireSender, { kind: "message", text: "/start" });

    const cancelCase = await startDeposit(
      cancelSender,
      "opaque-order-960401",
    );
    const [cancelResponse, approvalResponse] = await Promise.all([
      sendUpdate(cancelSender, {
        kind: "callback",
        text: `pay:cancel:${cancelCase.attemptReference}`,
      }),
      sendUpdate(
        cancelSender,
        {
          kind: "pre_checkout_query",
          id: "pre-race-cancel",
          currency: "XTR",
          total_amount: 325,
          invoice_payload: cancelCase.payload,
        },
        9604111,
      ),
    ]);
    const cancelAttempt = await client.query(
      `SELECT status, approved_at
       FROM payments_paymentattempt WHERE reference = $1`,
      [cancelCase.attemptReference],
    );
    const cancelAllocations = await client.query(
      `SELECT status FROM wallet_walletallocation
       WHERE attempt_reference = $1`,
      [cancelCase.attemptReference],
    );

    if (approvalResponse.body.ok === true) {
      expect(approvalResponse.status).toBe(200);
      expect(cancelResponse.status).toBe(409);
      expect(cancelResponse.body).toMatchObject({
        reason: "attempt_already_approved",
      });
      expect(cancelAttempt.rows[0]).toMatchObject({ status: "active" });
      expect(cancelAttempt.rows[0].approved_at).not.toBeNull();
      expect(cancelAllocations.rows).toEqual([{ status: "allocated" }]);
    } else {
      expect(cancelResponse.status).toBe(200);
      expect(cancelResponse.body.attempt).toMatchObject({
        status: "cancelled",
      });
      expect(approvalResponse.status).toBe(200);
      expect(approvalResponse.body).toMatchObject({
        ok: false,
        reason: "attempt_cancelled",
      });
      expect(cancelAttempt.rows[0]).toEqual({
        status: "cancelled",
        approved_at: null,
      });
      expect(cancelAllocations.rows).toEqual([{ status: "released" }]);
    }
    const cancelObligation = await client.query(
      `SELECT o.status
       FROM payments_paymentobligation o
       JOIN quotes_quote q ON q.id = o.quote_id
       JOIN orders_order ord ON ord.id = q.order_id
       WHERE ord.reference = $1 AND o.kind = 'deposit'`,
      ["opaque-order-960401"],
    );
    expect(cancelObligation.rows).toEqual([{ status: "unpaid" }]);

    const expireCase = await startDeposit(
      expireSender,
      "opaque-order-960402",
    );
    const [expireResult, expireApproval] = await Promise.all([
      runOutbox([
        "payment-expire",
        "--telegram-id",
        expireSender,
        "--attempt-reference",
        expireCase.attemptReference,
      ]),
      sendUpdate(
        expireSender,
        {
          kind: "pre_checkout_query",
          id: "pre-race-expire",
          currency: "XTR",
          total_amount: 325,
          invoice_payload: expireCase.payload,
        },
        9604222,
      ),
    ]);
    expect(expireResult.code, expireResult.stderr).toBe(0);
    const expireAttempt = await client.query(
      `SELECT status, approved_at
       FROM payments_paymentattempt WHERE reference = $1`,
      [expireCase.attemptReference],
    );
    const expireAllocations = await client.query(
      `SELECT status FROM wallet_walletallocation
       WHERE attempt_reference = $1`,
      [expireCase.attemptReference],
    );
    if (expireApproval.body.ok === true) {
      expect(expireApproval.status).toBe(200);
      expect(expireAttempt.rows[0]).toMatchObject({ status: "active" });
      expect(expireAttempt.rows[0].approved_at).not.toBeNull();
      expect(expireAllocations.rows).toEqual([{ status: "allocated" }]);
    } else {
      expect(expireApproval.status).toBe(200);
      expect(expireApproval.body).toMatchObject({
        ok: false,
        reason: "attempt_expired",
      });
      expect(expireAttempt.rows[0]).toEqual({
        status: "expired",
        approved_at: null,
      });
      expect(expireAllocations.rows).toEqual([{ status: "released" }]);
    }
    const expireObligation = await client.query(
      `SELECT o.status
       FROM payments_paymentobligation o
       JOIN quotes_quote q ON q.id = o.quote_id
       JOIN orders_order ord ON ord.id = q.order_id
       WHERE ord.reference = $1 AND o.kind = 'deposit'`,
      ["opaque-order-960402"],
    );
    expect(expireObligation.rows).toEqual([{ status: "unpaid" }]);
  } finally {
    await client.end();
  }
}, 30_000);
