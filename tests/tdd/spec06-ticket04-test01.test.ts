import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Wallet top-up rejects invalid amounts and shows 100 Stars with zero applied credit and a 100 XTR invoice", async () => {
  const state = readHarnessState();
  const senderId = "964101";
  const persian = /[\u0600-\u06FF]/;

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
    await sendUpdate(senderId, { kind: "message", text: "/start" });
    const customer = await client.query(
      "SELECT id::int AS id FROM access_customer WHERE telegram_id = $1",
      [senderId],
    );
    const customerId = customer.rows[0].id as number;
    const grant = await client.query(
      `INSERT INTO wallet_walletgrant
         (customer_id, source_reference, amount, offering_scope, created_at)
       VALUES ($1, $2, 250, '[]'::jsonb, $3)
       RETURNING id::int AS id`,
      [customerId, `discount:TOPUP250-${senderId}`, "2026-12-01T09:00:00Z"],
    );
    await client.query(
      `INSERT INTO wallet_walletledgerentry
         (customer_id, grant_id, amount, created_at)
       VALUES ($1, $2, 250, $3)`,
      [customerId, grant.rows[0].id, "2026-12-01T09:00:00Z"],
    );

    const wallet = await sendUpdate(senderId, {
      kind: "message",
      text: "/wallet",
    });
    expect(wallet.status).toBe(200);
    expect(wallet.body).toMatchObject({
      view: "wallet",
      balance: { available: 250, allocated: 0 },
    });
    expect(wallet.body.buttons).toContainEqual(
      expect.objectContaining({ action: "wallet:top_up" }),
    );

    const prompt = await sendUpdate(senderId, {
      kind: "callback",
      text: "wallet:top_up",
    });
    expect(prompt.status).toBe(200);
    expect(prompt.body.message).toMatch(persian);

    for (const invalid of ["", "0", "-10", "12.5"]) {
      const rejected = await sendUpdate(senderId, {
        kind: "message",
        text: invalid,
      });
      expect(rejected.status).toBe(400);
      expect(rejected.body).toMatchObject({
        reason: "invalid_top_up_amount",
        action: "view:wallet",
        message: expect.stringMatching(persian),
      });
    }
    const attemptsAfterInvalid = await client.query(
      `SELECT count(*)::int AS count FROM payments_paymentattempt
       WHERE customer_id = $1`,
      [customerId],
    );
    expect(attemptsAfterInvalid.rows).toEqual([{ count: 0 }]);

    const started = await sendUpdate(senderId, {
      kind: "message",
      text: "100",
    });
    expect(started.status).toBe(200);
    expect(started.body.message).toMatch(persian);
    expect(started.body.total).toBe(100);
    expect(started.body.funding).toEqual({
      amount_due: 100,
      credit_applied: 0,
      external_amount: 100,
    });
    expect(started.body.invoice).toMatchObject({
      currency: "XTR",
      amount: 100,
    });
    expect(typeof started.body.invoice.payload).toBe("string");
    expect(started.body.invoice.payload.length).toBeGreaterThan(0);
    const attemptReference = started.body.attempt.reference as string;
    const invoicePayload = started.body.invoice.payload as string;

    const attempt = await client.query(
      `SELECT purpose, status, obligation_id, amount_due, credit_applied,
              external_amount, currency, invoice_payload
       FROM payments_paymentattempt WHERE reference = $1`,
      [attemptReference],
    );
    expect(attempt.rows).toEqual([
      {
        purpose: "top_up",
        status: "active",
        obligation_id: null,
        amount_due: 100,
        credit_applied: 0,
        external_amount: 100,
        currency: "XTR",
        invoice_payload: invoicePayload,
      },
    ]);
    const allocations = await client.query(
      `SELECT count(*)::int AS count FROM wallet_walletallocation
       WHERE attempt_reference = $1`,
      [attemptReference],
    );
    expect(allocations.rows).toEqual([{ count: 0 }]);
    const ledger = await client.query(
      `SELECT amount FROM wallet_walletledgerentry
       WHERE customer_id = $1 ORDER BY id`,
      [customerId],
    );
    expect(ledger.rows.map((row) => row.amount)).toEqual([250]);
  } finally {
    await client.end();
  }
}, 30_000);
