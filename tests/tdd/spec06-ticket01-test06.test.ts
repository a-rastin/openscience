import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Checkout refuses missing Quote, foreign Order, paid obligation and departed membership while fully covered credit skips the invoice", async () => {
  const state = readHarnessState();
  const ownerId = "960601";
  const foreignId = "960602";
  const coveredId = "960603";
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

  const customerIdFor = async (sender: string) => {
    const result = await client.query(
      "SELECT id::int AS id FROM access_customer WHERE telegram_id = $1",
      [sender],
    );
    return result.rows[0].id as number;
  };

  const addOrderWithQuote = async (
    customerId: number,
    reference: string,
    depositStatus = "unpaid",
  ) => {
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
       VALUES ($1, 'deposit', 425, $2), ($1, 'final_payment', 425, 'unpaid')`,
      [quote.rows[0].id, depositStatus],
    );
    return quote.rows[0].id as number;
  };

  try {
    await control("PUT", {
      memberships: {
        [ownerId]: { status: "member" },
        [foreignId]: { status: "member" },
        [coveredId]: { status: "member" },
      },
    });
    for (const sender of [ownerId, foreignId, coveredId]) {
      expect(
        (await sendUpdate(sender, { kind: "message", text: "/start" }))
          .status,
      ).toBe(200);
    }
    const ownerCustomer = await customerIdFor(ownerId);
    const foreignCustomer = await customerIdFor(foreignId);
    const coveredCustomer = await customerIdFor(coveredId);

    const noQuoteRef = "opaque-order-960601-no-quote";
    await client.query(
      `INSERT INTO orders_order
         (customer_id, reference, title, researcher_name, offering, state, intake_completed)
       VALUES ($1, $2, 'بدون قیمت', 'پژوهشگر', 'thesis_proposal', 'awaiting_deposit', TRUE)`,
      [ownerCustomer, noQuoteRef],
    );
    const missingQuote = await sendUpdate(ownerId, {
      kind: "callback",
      text: `pay:deposit:${noQuoteRef}`,
    });
    expect(missingQuote.status).toBe(409);
    expect(missingQuote.body).toMatchObject({
      reason: "quote_missing",
      action: "open_order_detail",
    });

    const foreignRef = "opaque-order-960602-foreign";
    await addOrderWithQuote(foreignCustomer, foreignRef);
    const foreign = await sendUpdate(ownerId, {
      kind: "callback",
      text: `pay:deposit:${foreignRef}`,
    });
    expect(foreign.status).toBe(404);
    expect(foreign.body).toMatchObject({
      reason: "order_not_found",
      action: "return_to_main_menu",
    });
    expect(JSON.stringify(foreign.body)).not.toContain(foreignRef);

    const paidRef = "opaque-order-960601-paid";
    await addOrderWithQuote(ownerCustomer, paidRef, "paid");
    const paid = await sendUpdate(ownerId, {
      kind: "callback",
      text: `pay:deposit:${paidRef}`,
    });
    expect(paid.status).toBe(409);
    expect(paid.body).toMatchObject({
      reason: "obligation_already_paid",
      action: "open_order_detail",
    });
    expect(
      (
        await client.query(
          `SELECT count(*)::int AS count FROM payments_paymentattempt
           WHERE customer_id = $1`,
          [ownerCustomer],
        )
      ).rows,
    ).toEqual([{ count: 0 }]);

    await control("PUT", {
      memberships: {
        [ownerId]: { status: "left" },
        [foreignId]: { status: "member" },
        [coveredId]: { status: "member" },
      },
    });
    const departed = await sendUpdate(ownerId, {
      kind: "callback",
      text: `pay:deposit:${noQuoteRef}`,
    });
    expect(departed.status).toBe(403);
    expect(departed.body).toMatchObject({
      reason: "channel_membership_required",
    });
    expect(
      (
        await client.query(
          `SELECT count(*)::int AS count FROM payments_paymentattempt
           WHERE customer_id = $1`,
          [ownerCustomer],
        )
      ).rows,
    ).toEqual([{ count: 0 }]);

    const coveredRef = "opaque-order-960603-covered";
    const coveredQuote = await addOrderWithQuote(coveredCustomer, coveredRef);
    const grant = await client.query(
      `INSERT INTO wallet_walletgrant
         (customer_id, source_reference, amount, offering_scope, created_at)
       VALUES ($1, $2, 425, '[]'::jsonb, $3)
       RETURNING id::int AS id`,
      [coveredCustomer, `discount:COVERED-${coveredId}`, "2026-12-01T09:00:00Z"],
    );
    await client.query(
      `INSERT INTO wallet_walletledgerentry
         (customer_id, grant_id, amount, created_at)
       VALUES ($1, $2, 425, $3)`,
      [coveredCustomer, grant.rows[0].id, "2026-12-01T09:00:00Z"],
    );
    const covered = await sendUpdate(coveredId, {
      kind: "callback",
      text: `pay:deposit:${coveredRef}`,
    });
    expect(covered.status).toBe(200);
    expect(covered.body).toMatchObject({
      view: "order_detail",
      message: expect.stringMatching(persian),
    });
    expect(covered.body.invoice).toBeUndefined();
    expect(covered.body.message).toContain("در انتظار بررسی");
    expect(covered.body.message).toContain("تسویه‌شده");
    const coveredAttemptRef = (
      await client.query(
        `SELECT reference FROM payments_paymentattempt
         WHERE customer_id = $1 ORDER BY id DESC LIMIT 1`,
        [coveredCustomer],
      )
    ).rows[0].reference as string;
    const coveredAttempt = await client.query(
      `SELECT invoice_payload, credit_applied, external_amount, status
       FROM payments_paymentattempt WHERE reference = $1`,
      [coveredAttemptRef],
    );
    expect(coveredAttempt.rows).toEqual([
      {
        invoice_payload: null,
        credit_applied: 425,
        external_amount: 0,
        status: "settled",
      },
    ]);
    const coveredReservation = await client.query(
      `SELECT amount_due, stars_due FROM wallet_walletreservation
       WHERE attempt_reference = $1`,
      [coveredAttemptRef],
    );
    expect(coveredReservation.rows).toEqual([
      { amount_due: 425, stars_due: 0 },
    ]);
    const coveredAllocation = await client.query(
      `SELECT amount, status FROM wallet_walletallocation
       WHERE attempt_reference = $1`,
      [coveredAttemptRef],
    );
    expect(coveredAllocation.rows).toEqual([
      { amount: 425, status: "spent" },
    ]);
    const quoteRows = await client.query(
      `SELECT option, total, duration FROM quotes_quote WHERE id = $1`,
      [coveredQuote],
    );
    expect(quoteRows.rows).toEqual([
      { option: "rush", total: 850, duration: 3 },
    ]);
  } finally {
    await client.end();
  }
}, 30_000);
