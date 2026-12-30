import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Cancellation and expiry before approval invalidate the invoice and release scoped credit once", async () => {
  const state = readHarnessState();
  const cancelSender = "960301";
  const expireSender = "960302";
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

  const seedOrder = async (sender: string, reference: string) => {
    const customer = await client.query(
      "SELECT id::int AS id FROM access_customer WHERE telegram_id = $1",
      [sender],
    );
    const customerId = customer.rows[0].id as number;
    const order = await client.query(
      `INSERT INTO orders_order
         (customer_id, reference, title, researcher_name, offering, state, intake_completed)
       VALUES ($1, $2, 'پایان‌نامه', 'پژوهشگر', 'thesis', 'awaiting_deposit', TRUE)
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
    const thesisGrant = await client.query(
      `INSERT INTO wallet_walletgrant
         (customer_id, source_reference, amount, offering_scope, created_at)
       VALUES ($1, $2, 80, '["thesis"]'::jsonb, $3)
       RETURNING id::int AS id`,
      [customerId, `discount:THESIS80-${sender}`, "2026-12-01T09:00:00Z"],
    );
    const unrestrictedGrant = await client.query(
      `INSERT INTO wallet_walletgrant
         (customer_id, source_reference, amount, offering_scope, created_at)
       VALUES ($1, $2, 100, '[]'::jsonb, $3)
       RETURNING id::int AS id`,
      [customerId, `discount:SHOP100-${sender}`, "2026-12-01T10:00:00Z"],
    );
    for (const [grantId, amount] of [
      [thesisGrant.rows[0].id, 80],
      [unrestrictedGrant.rows[0].id, 100],
    ] as const) {
      await client.query(
        `INSERT INTO wallet_walletledgerentry
           (customer_id, grant_id, amount, created_at)
         VALUES ($1, $2, $3, $4)`,
        [customerId, grantId, amount, "2026-12-01T09:00:00Z"],
      );
    }
    return { customerId };
  };

  const assertWalletAndLedger = async (
    customerId: number,
    available: number,
    allocated: number,
  ) => {
    const wallet = await client.query(
      `SELECT COALESCE(SUM(e.amount), 0)::int AS credited
       FROM wallet_walletledgerentry e WHERE e.customer_id = $1`,
      [customerId],
    );
    const allocations = await client.query(
      `SELECT COALESCE(SUM(a.amount), 0)::int AS allocated
       FROM wallet_walletallocation a
       JOIN wallet_walletgrant g ON g.id = a.grant_id
       WHERE g.customer_id = $1 AND a.status = 'allocated'`,
      [customerId],
    );
    expect(wallet.rows[0].credited - allocations.rows[0].allocated).toBe(
      available,
    );
    expect(allocations.rows[0].allocated).toBe(allocated);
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

    const cancelOrderRef = "opaque-order-960301";
    const cancelSeed = await seedOrder(cancelSender, cancelOrderRef);
    const cancelStarted = await sendUpdate(cancelSender, {
      kind: "callback",
      text: `pay:deposit:${cancelOrderRef}`,
    });
    expect(cancelStarted.status).toBe(200);
    expect(cancelStarted.body).toMatchObject({
      funding: { amount_due: 425, credit_applied: 180, external_amount: 245 },
      invoice: { currency: "XTR", amount: 245 },
    });
    const cancelAttemptRef = cancelStarted.body.attempt.reference as string;
    const cancelPayload = cancelStarted.body.invoice.payload as string;
    const cancelButton = (
      cancelStarted.body.buttons as Array<{ text: string; action: string }>
    ).find((button) => button.action.startsWith("pay:cancel:"));
    expect(cancelButton).toBeDefined();
    expect(cancelButton?.action).toBe(`pay:cancel:${cancelAttemptRef}`);
    expect(cancelButton?.text).toMatch(persian);

    const cancelled = await sendUpdate(cancelSender, {
      kind: "callback",
      text: cancelButton?.action,
    });
    expect(cancelled.status).toBe(200);
    expect(cancelled.body).toMatchObject({
      view: "checkout_cancelled",
      message: expect.stringMatching(persian),
      attempt: { reference: cancelAttemptRef, status: "cancelled" },
    });
    const afterCancel = await client.query(
      `SELECT a.amount, a.status, g.offering_scope
       FROM wallet_walletallocation a
       JOIN wallet_walletgrant g ON g.id = a.grant_id
       WHERE a.attempt_reference = $1 ORDER BY a.id`,
      [cancelAttemptRef],
    );
    expect(afterCancel.rows).toEqual([
      { amount: 80, status: "released", offering_scope: ["thesis"] },
      { amount: 100, status: "released", offering_scope: [] },
    ]);
    await assertWalletAndLedger(cancelSeed.customerId, 180, 0);
    const ledgerAfterCancel = await client.query(
      `SELECT amount FROM wallet_walletledgerentry
       WHERE customer_id = $1 ORDER BY id`,
      [cancelSeed.customerId],
    );
    expect(ledgerAfterCancel.rows.map((row) => row.amount)).toEqual([80, 100]);

    const cancelReplay = await sendUpdate(cancelSender, {
      kind: "callback",
      text: cancelButton?.action,
    });
    expect(cancelReplay.status).toBe(200);
    expect(cancelReplay.body).toMatchObject({
      attempt: { reference: cancelAttemptRef, status: "cancelled" },
    });
    await assertWalletAndLedger(cancelSeed.customerId, 180, 0);

    const cancelledPrecheckout = await sendUpdate(
      cancelSender,
      {
        kind: "pre_checkout_query",
        id: "pre-after-cancel",
        currency: "XTR",
        total_amount: 245,
        invoice_payload: cancelPayload,
      },
      9603111,
    );
    expect(cancelledPrecheckout.status).toBe(200);
    expect(cancelledPrecheckout.body).toMatchObject({ ok: false });
    const cancelledAttempt = await client.query(
      `SELECT status, approved_at FROM payments_paymentattempt WHERE reference = $1`,
      [cancelAttemptRef],
    );
    expect(cancelledAttempt.rows).toEqual([
      { status: "cancelled", approved_at: null },
    ]);

    const expireOrderRef = "opaque-order-960302";
    const expireSeed = await seedOrder(expireSender, expireOrderRef);
    const expireStarted = await sendUpdate(expireSender, {
      kind: "callback",
      text: `pay:deposit:${expireOrderRef}`,
    });
    expect(expireStarted.status).toBe(200);
    const expireAttemptRef = expireStarted.body.attempt.reference as string;
    const expirePayload = expireStarted.body.invoice.payload as string;
    const expiresAt = Date.parse(expireStarted.body.attempt.expires_at as string);
    expect(Number.isFinite(expiresAt)).toBe(true);

    const clock = await fetch(
      `${state.telegramApiBaseUrl}/__control/clock`,
      {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          now: new Date(expiresAt + 60_000).toISOString(),
        }),
      },
    );
    expect(clock.status).toBe(200);
    const expiredPrecheckout = await sendUpdate(
      expireSender,
      {
        kind: "pre_checkout_query",
        id: "pre-after-expiry",
        currency: "XTR",
        total_amount: 245,
        invoice_payload: expirePayload,
      },
      9603222,
    );
    expect(expiredPrecheckout.status).toBe(200);
    expect(expiredPrecheckout.body).toMatchObject({
      ok: false,
      reason: "attempt_expired",
    });
    const expiredAttempt = await client.query(
      `SELECT status, approved_at FROM payments_paymentattempt WHERE reference = $1`,
      [expireAttemptRef],
    );
    expect(expiredAttempt.rows).toEqual([
      { status: "expired", approved_at: null },
    ]);
    await assertWalletAndLedger(expireSeed.customerId, 180, 0);

    const expiredReplay = await sendUpdate(
      expireSender,
      {
        kind: "pre_checkout_query",
        id: "pre-after-expiry-retry",
        currency: "XTR",
        total_amount: 245,
        invoice_payload: expirePayload,
      },
      9603223,
    );
    expect(expiredReplay.status).toBe(200);
    expect(expiredReplay.body).toMatchObject({
      ok: false,
      reason: "attempt_expired",
    });
    await assertWalletAndLedger(expireSeed.customerId, 180, 0);
    const expireLedger = await client.query(
      `SELECT amount FROM wallet_walletledgerentry
       WHERE customer_id = $1 ORDER BY id`,
      [expireSeed.customerId],
    );
    expect(expireLedger.rows.map((row) => row.amount)).toEqual([80, 100]);
  } finally {
    await client.end();
  }
}, 30_000);
