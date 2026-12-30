import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Racing identical or different Deposit starts keeps one active attempt and resumes its frozen funding after restart", async () => {
  const state = readHarnessState();
  const senderId = "960501";
  const raceSender = "960502";
  const otherSender = "960503";

  const control = async (
    path: string,
    method: string,
    body?: unknown,
  ) => {
    const response = await fetch(`${state.telegramApiBaseUrl}${path}`, {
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

  const addOrder = async (sender: string, reference: string) => {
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
    return { customerId, orderId: order.rows[0].id as number };
  };

  const addGrant = async (
    customerId: number,
    source: string,
    amount: number,
    createdAt: string,
  ) => {
    const grant = await client.query(
      `INSERT INTO wallet_walletgrant
         (customer_id, source_reference, amount, offering_scope, created_at)
       VALUES ($1, $2, $3, '[]'::jsonb, $4)
       RETURNING id::int AS id`,
      [customerId, source, amount, createdAt],
    );
    await client.query(
      `INSERT INTO wallet_walletledgerentry
         (customer_id, grant_id, amount, created_at)
       VALUES ($1, $2, $3, $4)`,
      [customerId, grant.rows[0].id, amount, createdAt],
    );
  };

  try {
    await control("/__control", "PUT", {
      memberships: {
        [senderId]: { status: "member" },
        [raceSender]: { status: "member" },
        [otherSender]: { status: "member" },
      },
    });
    for (const sender of [senderId, raceSender, otherSender]) {
      expect(
        (await sendUpdate(sender, { kind: "message", text: "/start" }))
          .status,
      ).toBe(200);
    }

    const orderA = await addOrder(senderId, "opaque-order-960501-a");
    await addOrder(senderId, "opaque-order-960501-b");
    await addGrant(
      orderA.customerId,
      `discount:FROZEN-${senderId}`,
      100,
      "2026-12-01T09:00:00Z",
    );

    const [firstStart, secondStart] = await Promise.all([
      sendUpdate(senderId, {
        kind: "callback",
        text: "pay:deposit:opaque-order-960501-a",
      }),
      sendUpdate(senderId, {
        kind: "callback",
        text: "pay:deposit:opaque-order-960501-a",
      }),
    ]);
    expect(firstStart.status).toBe(200);
    expect(secondStart.status).toBe(200);
    const attemptReference = firstStart.body.attempt.reference as string;
    const invoicePayload = firstStart.body.invoice.payload as string;
    expect(secondStart.body.attempt.reference).toBe(attemptReference);
    expect(secondStart.body.invoice.payload).toBe(invoicePayload);
    expect(firstStart.body.funding).toEqual({
      amount_due: 425,
      credit_applied: 100,
      external_amount: 325,
    });

    const initialAttempts = await client.query(
      `SELECT reference, status, invoice_payload, amount_due,
              credit_applied, external_amount
       FROM payments_paymentattempt
       WHERE customer_id = $1 ORDER BY id`,
      [orderA.customerId],
    );
    expect(initialAttempts.rows).toEqual([
      {
        reference: attemptReference,
        status: "active",
        invoice_payload: invoicePayload,
        amount_due: 425,
        credit_applied: 100,
        external_amount: 325,
      },
    ]);

    await addGrant(
      orderA.customerId,
      `discount:LATER-${senderId}`,
      500,
      "2026-12-02T09:00:00Z",
    );
    await control("/__control/restart-server", "POST");
    const resumed = await sendUpdate(senderId, {
      kind: "callback",
      text: "pay:deposit:opaque-order-960501-a",
    });
    expect(resumed.status).toBe(200);
    expect(resumed.body.attempt.reference).toBe(attemptReference);
    expect(resumed.body.invoice.payload).toBe(invoicePayload);
    expect(resumed.body.funding).toEqual({
      amount_due: 425,
      credit_applied: 100,
      external_amount: 325,
    });
    const frozenAllocations = await client.query(
      `SELECT amount, status FROM wallet_walletallocation
       WHERE attempt_reference = $1 ORDER BY id`,
      [attemptReference],
    );
    expect(frozenAllocations.rows).toEqual([
      { amount: 100, status: "allocated" },
    ]);
    const attemptCount = await client.query(
      `SELECT count(*)::int AS count FROM payments_paymentattempt
       WHERE customer_id = $1`,
      [orderA.customerId],
    );
    expect(attemptCount.rows).toEqual([{ count: 1 }]);

    const blocked = await sendUpdate(senderId, {
      kind: "callback",
      text: "pay:deposit:opaque-order-960501-b",
    });
    expect(blocked.status).toBe(409);
    expect(blocked.body).toMatchObject({
      reason: "active_attempt_exists",
      action: "resume_active_attempt",
      active_attempt: {
        reference: attemptReference,
        purpose: "deposit",
        status: "active",
        order_reference: "opaque-order-960501-a",
        invoice_payload: invoicePayload,
      },
    });
    const stillOneAttempt = await client.query(
      `SELECT count(*)::int AS count FROM payments_paymentattempt
       WHERE customer_id = $1`,
      [orderA.customerId],
    );
    expect(stillOneAttempt.rows).toEqual([{ count: 1 }]);

    const otherOrder = await addOrder(otherSender, "opaque-order-960503");
    await addGrant(
      otherOrder.customerId,
      `discount:OTHER-${otherSender}`,
      100,
      "2026-12-01T09:00:00Z",
    );
    const otherStarted = await sendUpdate(otherSender, {
      kind: "callback",
      text: "pay:deposit:opaque-order-960503",
    });
    expect(otherStarted.status).toBe(200);
    expect(otherStarted.body.invoice.payload).not.toBe(invoicePayload);

    const raceA = await addOrder(raceSender, "opaque-order-960502-a");
    await addOrder(raceSender, "opaque-order-960502-b");
    await addGrant(
      raceA.customerId,
      `discount:RACE-${raceSender}`,
      100,
      "2026-12-01T09:00:00Z",
    );
    const [raceFirst, raceSecond] = await Promise.all([
      sendUpdate(raceSender, {
        kind: "callback",
        text: "pay:deposit:opaque-order-960502-a",
      }),
      sendUpdate(raceSender, {
        kind: "callback",
        text: "pay:deposit:opaque-order-960502-b",
      }),
    ]);
    expect([raceFirst.status, raceSecond.status].sort()).toEqual([200, 409]);
    const raceWinner =
      raceFirst.status === 200 ? raceFirst : raceSecond;
    const raceLoser = raceFirst.status === 409 ? raceFirst : raceSecond;
    const raceWinnerReference = raceWinner.body.attempt.reference as string;
    expect(raceLoser.body).toMatchObject({
      reason: "active_attempt_exists",
      active_attempt: { reference: raceWinnerReference },
    });
    const raceAttempts = await client.query(
      `SELECT reference, status FROM payments_paymentattempt
       WHERE customer_id = $1`,
      [raceA.customerId],
    );
    expect(raceAttempts.rows).toEqual([
      { reference: raceWinnerReference, status: "active" },
    ]);
  } finally {
    await client.end();
  }
}, 30_000);
