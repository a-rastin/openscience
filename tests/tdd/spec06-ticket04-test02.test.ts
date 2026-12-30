import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Racing top-up and Deposit keeps one active attempt while reopening the same top-up resumes its amount and payload", async () => {
  const state = readHarnessState();
  const raceSender = "964201";
  const resumeSender = "964202";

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

  try {
    await control("/__control", "PUT", {
      memberships: {
        [raceSender]: { status: "member" },
        [resumeSender]: { status: "member" },
      },
    });
    await sendUpdate(raceSender, { kind: "message", text: "/start" });
    await sendUpdate(resumeSender, { kind: "message", text: "/start" });

    const raceCustomer = await client.query(
      "SELECT id::int AS id FROM access_customer WHERE telegram_id = $1",
      [raceSender],
    );
    const raceCustomerId = raceCustomer.rows[0].id as number;
    const reference = "opaque-order-964201";
    const order = await client.query(
      `INSERT INTO orders_order
         (customer_id, reference, title, researcher_name, offering, state, intake_completed)
       VALUES ($1, $2, 'پروپوزال', 'پژوهشگر', 'thesis_proposal', 'awaiting_deposit', TRUE)
       RETURNING id::int AS id`,
      [raceCustomerId, reference],
    );
    const quote = await client.query(
      `INSERT INTO quotes_quote (order_id, option, total, duration)
       VALUES ($1, 'rush', 850, 3) RETURNING id::int AS id`,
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
       VALUES ($1, $2, 100, '[]'::jsonb, $3)
       RETURNING id::int AS id`,
      [raceCustomerId, `discount:RACE100-${raceSender}`, "2026-12-01T09:00:00Z"],
    );
    await client.query(
      `INSERT INTO wallet_walletledgerentry
         (customer_id, grant_id, amount, created_at)
       VALUES ($1, $2, 100, $3)`,
      [raceCustomerId, grant.rows[0].id, "2026-12-01T09:00:00Z"],
    );

    const prompt = await sendUpdate(raceSender, {
      kind: "callback",
      text: "wallet:top_up",
    });
    expect(prompt.status).toBe(200);
    const [topUpRace, depositRace] = await Promise.all([
      sendUpdate(raceSender, { kind: "message", text: "150" }),
      sendUpdate(raceSender, {
        kind: "callback",
        text: `pay:deposit:${reference}`,
      }),
    ]);
    expect([topUpRace.status, depositRace.status].sort()).toEqual([200, 409]);
    const winner = topUpRace.status === 200 ? topUpRace : depositRace;
    const loser = topUpRace.status === 409 ? topUpRace : depositRace;
    const winnerReference = winner.body.attempt.reference as string;
    const expectedPurpose =
      winner === topUpRace ? "top_up" : "deposit";
    expect(winner.body.attempt.purpose).toBe(expectedPurpose);
    expect(loser.body).toMatchObject({
      reason: "active_attempt_exists",
      active_attempt: {
        reference: winnerReference,
        purpose: expectedPurpose,
      },
    });
    const raceAttempts = await client.query(
      `SELECT reference, purpose, status FROM payments_paymentattempt
       WHERE customer_id = $1 ORDER BY id`,
      [raceCustomerId],
    );
    expect(raceAttempts.rows).toEqual([
      {
        reference: winnerReference,
        purpose: expectedPurpose,
        status: "active",
      },
    ]);

    const resumeCustomer = await client.query(
      "SELECT id::int AS id FROM access_customer WHERE telegram_id = $1",
      [resumeSender],
    );
    const resumeCustomerId = resumeCustomer.rows[0].id as number;
    await sendUpdate(resumeSender, {
      kind: "callback",
      text: "wallet:top_up",
    });
    const started = await sendUpdate(resumeSender, {
      kind: "message",
      text: "100",
    });
    expect(started.status).toBe(200);
    const attemptReference = started.body.attempt.reference as string;
    const payload = started.body.invoice.payload as string;
    expect(started.body.funding).toEqual({
      amount_due: 100,
      credit_applied: 0,
      external_amount: 100,
    });

    await control("/__control/restart-server", "POST");
    await sendUpdate(resumeSender, {
      kind: "callback",
      text: "wallet:top_up",
    });
    const resumed = await sendUpdate(resumeSender, {
      kind: "message",
      text: "100",
    });
    expect(resumed.status).toBe(200);
    expect(resumed.body.attempt.reference).toBe(attemptReference);
    expect(resumed.body.invoice.payload).toBe(payload);
    expect(resumed.body.funding).toEqual({
      amount_due: 100,
      credit_applied: 0,
      external_amount: 100,
    });

    await sendUpdate(resumeSender, {
      kind: "callback",
      text: "wallet:top_up",
    });
    const changed = await sendUpdate(resumeSender, {
      kind: "message",
      text: "75",
    });
    expect(changed.status).toBe(409);
    expect(changed.body).toMatchObject({
      reason: "active_attempt_exists",
      active_attempt: {
        reference: attemptReference,
        purpose: "top_up",
        amount_due: 100,
        invoice_payload: payload,
      },
    });
    const resumedAttempts = await client.query(
      `SELECT reference, purpose, status, amount_due, invoice_payload
       FROM payments_paymentattempt
       WHERE customer_id = $1 ORDER BY id`,
      [resumeCustomerId],
    );
    expect(resumedAttempts.rows).toEqual([
      {
        reference: attemptReference,
        purpose: "top_up",
        status: "active",
        amount_due: 100,
        invoice_payload: payload,
      },
    ]);
    const allocations = await client.query(
      `SELECT count(*)::int AS count FROM wallet_walletallocation
       WHERE attempt_reference = $1`,
      [attemptReference],
    );
    expect(allocations.rows).toEqual([{ count: 0 }]);

    const cancelled = await sendUpdate(resumeSender, {
      kind: "callback",
      text: `pay:cancel:${attemptReference}`,
    });
    expect(cancelled.status).toBe(200);
    expect(cancelled.body).toMatchObject({
      view: "checkout_cancelled",
      attempt: { reference: attemptReference, status: "cancelled" },
    });
    const cancelledAttempt = await client.query(
      `SELECT status FROM payments_paymentattempt WHERE reference = $1`,
      [attemptReference],
    );
    expect(cancelledAttempt.rows).toEqual([{ status: "cancelled" }]);
  } finally {
    await client.end();
  }
}, 30_000);
