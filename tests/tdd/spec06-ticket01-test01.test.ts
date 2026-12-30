import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Starting a Rush Deposit shows the Persian funding breakdown and issues a 325 XTR invoice with a unique payload", async () => {
  const state = readHarnessState();
  const senderId = "960101";
  const displayName = "مشتری 960101";
  const reference = "opaque-order-960101";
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

  const sendUpdate = async (body: Record<string, unknown>) => {
    const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${state.botApiToken}`,
        "Content-Type": "application/json",
        "X-Telegram-Sender-Id": senderId,
      },
      body: JSON.stringify({
        display_name: displayName,
        chat_type: "private",
        kind: "callback",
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
    await control("PUT", {
      memberships: { [senderId]: { status: "member" } },
    });
    expect(
      (await sendUpdate({ kind: "message", text: "/start" })).status,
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
       VALUES ($1, $2, $3, $4, 'thesis_proposal', 'awaiting_deposit', TRUE)
       RETURNING id::int AS id`,
      [customerId, reference, "پروپوزال فوری", "پژوهشگر"],
    );
    const orderId = order.rows[0].id as number;
    const quote = await client.query(
      `INSERT INTO quotes_quote (order_id, option, total, duration)
       VALUES ($1, 'rush', 850, 3)
       RETURNING id::int AS id`,
      [orderId],
    );
    const quoteId = quote.rows[0].id as number;
    await client.query(
      `INSERT INTO payments_paymentobligation (quote_id, kind, amount, status)
       VALUES ($1, 'deposit', 425, 'unpaid'),
              ($1, 'final_payment', 425, 'unpaid')`,
      [quoteId],
    );
    const grant = await client.query(
      `INSERT INTO wallet_walletgrant
         (customer_id, source_reference, amount, offering_scope, created_at)
       VALUES ($1, $2, 100, '[]'::jsonb, $3)
       RETURNING id::int AS id`,
      [customerId, `discount:SHOP100-${senderId}`, "2026-12-01T09:00:00Z"],
    );
    await client.query(
      `INSERT INTO wallet_walletledgerentry
         (customer_id, grant_id, amount, created_at)
       VALUES ($1, $2, 100, $3)`,
      [customerId, grant.rows[0].id, "2026-12-01T09:00:00Z"],
    );

    const started = await sendUpdate({ text: `pay:deposit:${reference}` });
    expect(started.status).toBe(200);
    expect(started.body).toMatchObject({
      view: "checkout",
      message: expect.stringMatching(persian),
      quote: {
        order_reference: reference,
        option: "rush",
        total: 850,
        duration: 3,
      },
      funding: {
        amount_due: 425,
        credit_applied: 100,
        external_amount: 325,
      },
      attempt: {
        purpose: "deposit",
        status: "active",
      },
      invoice: {
        currency: "XTR",
        amount: 325,
      },
    });
    const message = String(started.body.message);
    expect(message).toContain("850");
    expect(message).toContain("3 روز");
    expect(message).toContain("425");
    expect(message).toContain("100");
    expect(message).toContain("325");
    expect(message).toMatch(/مبلغ قطعی|مبلغ کل/);
    expect(message).toMatch(/مدت تحویل/);
    expect(message).toMatch(/قسط/);
    expect(message).toMatch(/اعتبار/);
    expect(message).toMatch(/قابل پرداخت/);

    const attemptReference = started.body.attempt.reference as string;
    expect(attemptReference).toEqual(expect.any(String));
    const invoicePayload = started.body.invoice.payload as string;
    expect(invoicePayload).toEqual(expect.any(String));
    expect(invoicePayload.length).toBeGreaterThan(8);

    const storedAttempt = await client.query(
      `SELECT customer_id::int AS customer_id, reference, invoice_payload,
              amount_due, credit_applied, external_amount, currency, status
       FROM payments_paymentattempt
       WHERE reference = $1`,
      [attemptReference],
    );
    expect(storedAttempt.rows).toEqual([
      {
        customer_id: customerId,
        reference: attemptReference,
        invoice_payload: invoicePayload,
        amount_due: 425,
        credit_applied: 100,
        external_amount: 325,
        currency: "XTR",
        status: "active",
      },
    ]);

    const reservation = await client.query(
      `SELECT kind, offering, amount_due, stars_due
       FROM wallet_walletreservation
       WHERE attempt_reference = $1`,
      [attemptReference],
    );
    expect(reservation.rows).toEqual([
      {
        kind: "deposit",
        offering: "thesis_proposal",
        amount_due: 425,
        stars_due: 325,
      },
    ]);
    const allocations = await client.query(
      `SELECT amount, status
       FROM wallet_walletallocation
       WHERE attempt_reference = $1`,
      [attemptReference],
    );
    expect(allocations.rows).toEqual([
      { amount: 100, status: "allocated" },
    ]);

    const quoteRows = await client.query(
      `SELECT option, total, duration FROM quotes_quote WHERE id = $1`,
      [quoteId],
    );
    expect(quoteRows.rows).toEqual([
      { option: "rush", total: 850, duration: 3 },
    ]);
    const obligations = await client.query(
      `SELECT kind, amount, status
       FROM payments_paymentobligation
       WHERE quote_id = $1 ORDER BY kind`,
      [quoteId],
    );
    expect(obligations.rows).toEqual([
      { kind: "deposit", amount: 425, status: "unpaid" },
      { kind: "final_payment", amount: 425, status: "unpaid" },
    ]);
  } finally {
    await client.end();
  }
}, 30_000);
