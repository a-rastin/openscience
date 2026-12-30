import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Final Payment starts only for a ready Order and shows the fixed installment funding", async () => {
  const state = readHarnessState();
  const senderId = "965101";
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
        display_name: `مشتری ${senderId}`,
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

  let originalRate: { id: number; base_price: number } | undefined;

  try {
    await control("PUT", { memberships: { [senderId]: { status: "member" } } });
    expect(
      (await sendUpdate({ kind: "message", text: "/start" })).status,
    ).toBe(200);
    const customer = await client.query(
      "SELECT id::int AS id FROM access_customer WHERE telegram_id = $1",
      [senderId],
    );
    const customerId = customer.rows[0].id as number;

    const seedOrder = async (
      reference: string,
      orderState: string,
    ): Promise<{ orderId: number; quoteId: number }> => {
      const order = await client.query(
        `INSERT INTO orders_order
           (customer_id, reference, title, researcher_name, offering, state, intake_completed)
         VALUES ($1, $2, 'پروپوزال فوری', 'پژوهشگر', 'thesis_proposal', $3, TRUE)
         RETURNING id::int AS id`,
        [customerId, reference, orderState],
      );
      const quote = await client.query(
        `INSERT INTO quotes_quote (order_id, option, total, duration)
         VALUES ($1, 'rush', 850, 3)
         RETURNING id::int AS id`,
        [order.rows[0].id],
      );
      await client.query(
        `INSERT INTO payments_paymentobligation (quote_id, kind, amount, status)
         VALUES ($1, 'deposit', 425, 'paid'),
                ($1, 'final_payment', 425, 'unpaid')`,
        [quote.rows[0].id],
      );
      return {
        orderId: order.rows[0].id as number,
        quoteId: quote.rows[0].id as number,
      };
    };

    const awaitingReviewRef = "opaque-order-965101-review";
    const acceptedRef = "opaque-order-965101-accepted";
    await seedOrder(awaitingReviewRef, "awaiting_review");
    await seedOrder(acceptedRef, "accepted");

    for (const reference of [awaitingReviewRef, acceptedRef]) {
      const blocked = await sendUpdate({
        kind: "callback",
        text: `pay:final_payment:${reference}`,
      });
      expect(blocked.status).toBe(409);
      expect(blocked.body).toMatchObject({
        reason: "checkout_unavailable",
        action: "open_order_detail",
      });
    }
    const attemptsAfterBlocked = await client.query(
      `SELECT count(*)::int AS count FROM payments_paymentattempt
       WHERE customer_id = $1`,
      [customerId],
    );
    expect(attemptsAfterBlocked.rows).toEqual([{ count: 0 }]);

    const readyRef = "opaque-order-965101-ready";
    const ready = await seedOrder(readyRef, "ready_for_final_payment");
    await client.query(
      `INSERT INTO orders_filereference (order_id, reference, purpose, available)
       VALUES ($1, $2, 'archive', TRUE)`,
      [ready.orderId, `archive-${senderId}`],
    );
    const grant = await client.query(
      `INSERT INTO wallet_walletgrant
         (customer_id, source_reference, amount, offering_scope, created_at)
       VALUES ($1, $2, 100, '[]'::jsonb, $3)
       RETURNING id::int AS id`,
      [customerId, `discount:FINAL100-${senderId}`, "2026-12-01T09:00:00Z"],
    );
    await client.query(
      `INSERT INTO wallet_walletledgerentry
         (customer_id, grant_id, amount, created_at)
       VALUES ($1, $2, 100, $3)`,
      [customerId, grant.rows[0].id, "2026-12-01T09:00:00Z"],
    );

    const rate = await client.query(
      `SELECT r.id::int AS id, r.base_price
       FROM catalog_rate r
       JOIN catalog_offering o ON o.id = r.offering_id
       WHERE o.key = 'thesis_proposal' AND r.degree_id IS NULL
       UNION ALL
       SELECT r.id::int AS id, r.base_price
       FROM catalog_rate r
       JOIN catalog_offering o ON o.id = r.offering_id
       JOIN catalog_degree d ON d.id = r.degree_id
       WHERE o.key = 'thesis_proposal' AND d.key = 'masters'`,
    );
    originalRate = rate.rows[0];
    await client.query(
      "UPDATE catalog_rate SET base_price = 1234 WHERE id = $1",
      [originalRate!.id],
    );

    const started = await sendUpdate({
      kind: "callback",
      text: `pay:final_payment:${readyRef}`,
    });
    expect(started.status).toBe(200);
    expect(started.body).toMatchObject({
      view: "checkout",
      message: expect.stringMatching(persian),
      quote: {
        order_reference: readyRef,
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
        purpose: "final_payment",
        status: "active",
        amount_due: 425,
        credit_applied: 100,
        external_amount: 325,
        currency: "XTR",
        obligation_kind: "final_payment",
        order_reference: readyRef,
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
    expect(message).toMatch(/تسویه‌حساب/);
    expect(message).toMatch(/مدت تحویل/);
    expect(message).toMatch(/قسط/);
    expect(message).toMatch(/اعتبار/);
    expect(message).toMatch(/قابل پرداخت/);

    const attemptReference = started.body.attempt.reference as string;
    const invoicePayload = started.body.invoice.payload as string;
    expect(typeof invoicePayload).toBe("string");
    expect(invoicePayload.length).toBeGreaterThan(8);

    const attempt = await client.query(
      `SELECT purpose, status, obligation_id::int AS obligation_id,
              amount_due, credit_applied, external_amount, currency,
              invoice_payload
       FROM payments_paymentattempt WHERE reference = $1`,
      [attemptReference],
    );
    expect(attempt.rows).toEqual([
      {
        purpose: "final_payment",
        status: "active",
        obligation_id: expect.any(Number),
        amount_due: 425,
        credit_applied: 100,
        external_amount: 325,
        currency: "XTR",
        invoice_payload: invoicePayload,
      },
    ]);

    const reservation = await client.query(
      `SELECT kind, offering, amount_due, stars_due
       FROM wallet_walletreservation WHERE attempt_reference = $1`,
      [attemptReference],
    );
    expect(reservation.rows).toEqual([
      {
        kind: "final_payment",
        offering: "thesis_proposal",
        amount_due: 425,
        stars_due: 325,
      },
    ]);
    const allocations = await client.query(
      `SELECT amount, status FROM wallet_walletallocation
       WHERE attempt_reference = $1`,
      [attemptReference],
    );
    expect(allocations.rows).toEqual([
      { amount: 100, status: "allocated" },
    ]);
    const obligations = await client.query(
      `SELECT kind, amount, status FROM payments_paymentobligation
       WHERE quote_id = $1 ORDER BY kind`,
      [ready.quoteId],
    );
    expect(obligations.rows).toEqual([
      { kind: "deposit", amount: 425, status: "paid" },
      { kind: "final_payment", amount: 425, status: "unpaid" },
    ]);
  } finally {
    if (originalRate !== undefined) {
      await client.query(
        "UPDATE catalog_rate SET base_price = $1 WHERE id = $2",
        [originalRate.base_price, originalRate.id],
      );
    }
    await client.end();
  }
}, 30_000);
