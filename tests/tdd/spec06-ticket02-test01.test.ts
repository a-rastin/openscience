import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("A matching Telegram success after membership lapses settles the Deposit once and moves the Order to awaiting review", async () => {
  const state = readHarnessState();
  const senderId = "962101";
  const displayName = "مشتری 962101";
  const reference = "opaque-order-962101";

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
        display_name: displayName,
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
    expect(
      (await sendUpdate(senderId, { kind: "message", text: "/start" })).status,
    ).toBe(200);

    const customer = await client.query(
      "SELECT id::int AS id FROM access_customer WHERE telegram_id = $1",
      [senderId],
    );
    expect(customer.rows).toHaveLength(1);
    const customerId = customer.rows[0].id as number;

    const order = await client.query(
      `INSERT INTO orders_order
         (customer_id, reference, title, researcher_name, offering, state, intake_completed)
       VALUES ($1, $2, 'پروپوزال فوری', 'پژوهشگر', 'thesis_proposal', 'awaiting_deposit', TRUE)
       RETURNING id::int AS id`,
      [customerId, reference],
    );
    const orderId = order.rows[0].id as number;
    const quote = await client.query(
      `INSERT INTO quotes_quote (order_id, option, total, duration)
       VALUES ($1, 'rush', 850, 3)
       RETURNING id::int AS id`,
      [orderId],
    );
    const quoteId = quote.rows[0].id as number;
    const obligations = await client.query(
      `INSERT INTO payments_paymentobligation (quote_id, kind, amount, status)
       VALUES ($1, 'deposit', 425, 'unpaid'),
              ($1, 'final_payment', 425, 'unpaid')
       RETURNING id::int AS id, kind`,
      [quoteId],
    );
    const depositObligationId = obligations.rows.find(
      (row) => row.kind === "deposit",
    ).id as number;
    const grant = await client.query(
      `INSERT INTO wallet_walletgrant
         (customer_id, source_reference, amount, offering_scope, created_at)
       VALUES ($1, $2, 100, '[]'::jsonb, $3)
       RETURNING id::int AS id`,
      [customerId, `discount:SETTLE100-${senderId}`, "2026-12-01T09:00:00Z"],
    );
    await client.query(
      `INSERT INTO wallet_walletledgerentry
         (customer_id, grant_id, amount, created_at)
       VALUES ($1, $2, 100, $3)`,
      [customerId, grant.rows[0].id, "2026-12-01T09:00:00Z"],
    );

    const started = await sendUpdate(senderId, {
      kind: "callback",
      text: `pay:deposit:${reference}`,
    });
    expect(started.status).toBe(200);
    const attemptReference = started.body.attempt.reference as string;
    const payload = started.body.invoice.payload as string;

    const approved = await sendUpdate(
      senderId,
      {
        kind: "pre_checkout_query",
        id: "pre-962101",
        currency: "XTR",
        total_amount: 325,
        invoice_payload: payload,
      },
      9621011,
    );
    expect(approved.status).toBe(200);
    expect(approved.body).toEqual({ ok: true });

    const beforeSuccess = await client.query(
      `SELECT ord.state AS order_state,
              att.status AS attempt_status,
              ob.status AS obligation_status,
              al.status AS allocation_status
       FROM payments_paymentattempt att
       JOIN payments_paymentobligation ob ON ob.id = att.obligation_id
       JOIN quotes_quote q ON q.id = ob.quote_id
       JOIN orders_order ord ON ord.id = q.order_id
       JOIN wallet_walletallocation al ON al.attempt_reference = att.reference
       WHERE att.reference = $1`,
      [attemptReference],
    );
    expect(beforeSuccess.rows).toEqual([
      {
        order_state: "awaiting_deposit",
        attempt_status: "active",
        obligation_status: "unpaid",
        allocation_status: "allocated",
      },
    ]);
    const ledgerBefore = await client.query(
      `SELECT amount FROM wallet_walletledgerentry
       WHERE customer_id = $1 ORDER BY id`,
      [customerId],
    );
    expect(ledgerBefore.rows.map((row) => row.amount)).toEqual([100]);
    const receiptsBefore = await client.query(
      "SELECT count(*)::int AS count FROM payments_paymentreceipt WHERE customer_id = $1",
      [customerId],
    );
    expect(receiptsBefore.rows).toEqual([{ count: 0 }]);

    await control("PUT", { memberships: { [senderId]: { status: "left" } } });
    const settled = await sendUpdate(
      senderId,
      {
        kind: "successful_payment",
        currency: "XTR",
        total_amount: 325,
        invoice_payload: payload,
        telegram_payment_charge_id: "charge-962101",
        provider_payment_charge_id: "provider-962101",
      },
      9621012,
    );
    expect(settled.status).toBe(200);
    expect(settled.body).toMatchObject({ view: "order_detail" });
    expect(String(settled.body.message)).toContain("در انتظار بررسی");

    const receipt = await client.query(
      `SELECT customer_id::int AS customer_id,
              obligation_id::int AS obligation_id,
              attempt_id::int AS attempt_id,
              amount, currency, invoice_payload,
              telegram_payment_charge_id, provider_payment_charge_id,
              evidence
       FROM payments_paymentreceipt
       WHERE telegram_payment_charge_id = $1`,
      ["charge-962101"],
    );
    expect(receipt.rows).toHaveLength(1);
    expect(receipt.rows[0]).toMatchObject({
      customer_id: customerId,
      obligation_id: depositObligationId,
      amount: 325,
      currency: "XTR",
      invoice_payload: payload,
      telegram_payment_charge_id: "charge-962101",
      provider_payment_charge_id: "provider-962101",
    });
    expect(receipt.rows[0].evidence).toMatchObject({
      currency: "XTR",
      total_amount: 325,
      invoice_payload: payload,
      telegram_payment_charge_id: "charge-962101",
    });

    const effects = await client.query(
      `SELECT ord.state AS order_state,
              att.status AS attempt_status,
              ob.status AS obligation_status,
              al.status AS allocation_status,
              al.amount AS allocation_amount,
              c.first_deposit_settled_at
       FROM payments_paymentattempt att
       JOIN payments_paymentobligation ob ON ob.id = att.obligation_id
       JOIN quotes_quote q ON q.id = ob.quote_id
       JOIN orders_order ord ON ord.id = q.order_id
       JOIN wallet_walletallocation al ON al.attempt_reference = att.reference
       JOIN access_customer c ON c.id = ord.customer_id
       WHERE att.reference = $1`,
      [attemptReference],
    );
    expect(effects.rows).toEqual([
      {
        order_state: "awaiting_review",
        attempt_status: "settled",
        obligation_status: "paid",
        allocation_status: "spent",
        allocation_amount: 100,
        first_deposit_settled_at: expect.anything(),
      },
    ]);
    const ledgerAfter = await client.query(
      `SELECT amount FROM wallet_walletledgerentry
       WHERE customer_id = $1 ORDER BY id`,
      [customerId],
    );
    expect(ledgerAfter.rows.map((row) => row.amount)).toEqual([100, -100]);
    const obligationsAfter = await client.query(
      `SELECT kind, status FROM payments_paymentobligation
       WHERE quote_id = $1 ORDER BY kind`,
      [quoteId],
    );
    expect(obligationsAfter.rows).toEqual([
      { kind: "deposit", status: "paid" },
      { kind: "final_payment", status: "unpaid" },
    ]);
    const reservation = await client.query(
      `SELECT amount_due, stars_due FROM wallet_walletreservation
       WHERE attempt_reference = $1`,
      [attemptReference],
    );
    expect(reservation.rows).toEqual([{ amount_due: 425, stars_due: 325 }]);
  } finally {
    await client.end();
  }
}, 30_000);
