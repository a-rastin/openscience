import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Racing and replaying matching successes settles once while a failed settlement transaction leaves a retryable reservation", async () => {
  const state = readHarnessState();
  const raceSender = "962301";
  const retrySender = "962302";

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
    retryKey?: string,
  ) => {
    const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${state.botApiToken}`,
        "Content-Type": "application/json",
        "X-Telegram-Sender-Id": sender,
        ...(retryKey === undefined ? {} : { "Idempotency-Key": retryKey }),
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

  const seedStartedDeposit = async (sender: string, suffix: string) => {
    const customer = await client.query(
      "SELECT id::int AS id FROM access_customer WHERE telegram_id = $1",
      [sender],
    );
    const customerId = customer.rows[0].id as number;
    const reference = `opaque-order-${suffix}`;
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
       VALUES ($1, $2, 100, '[]'::jsonb, $3)
       RETURNING id::int AS id`,
      [customerId, `discount:RACE100-${suffix}`, "2026-12-01T09:00:00Z"],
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
    const attemptReference = started.body.attempt.reference as string;
    const payload = started.body.invoice.payload as string;
    const approved = await sendUpdate(
      sender,
      {
        kind: "pre_checkout_query",
        id: `pre-${suffix}`,
        currency: "XTR",
        total_amount: 325,
        invoice_payload: payload,
      },
      Number(`${suffix}0`),
    );
    expect(approved.body).toEqual({ ok: true });
    return { customerId, attemptReference, payload, quoteId: quote.rows[0].id };
  };

  try {
    await control("PUT", {
      memberships: {
        [raceSender]: { status: "member" },
        [retrySender]: { status: "member" },
      },
    });
    await sendUpdate(raceSender, { kind: "message", text: "/start" });
    await sendUpdate(retrySender, { kind: "message", text: "/start" });

    const race = await seedStartedDeposit(raceSender, "962301");
    const successEvidence = {
      kind: "successful_payment",
      currency: "XTR",
      total_amount: 325,
      invoice_payload: race.payload,
      telegram_payment_charge_id: "charge-962301",
      provider_payment_charge_id: "provider-962301",
    };
    const firstAttempt = await Promise.all([
      sendUpdate(raceSender, successEvidence, 9623011, "retry-962301-a"),
      sendUpdate(raceSender, successEvidence, 9623012, "retry-962301-b"),
    ]);
    const raceIds = [
      [9623011, "retry-962301-a"],
      [9623012, "retry-962301-b"],
    ] as const;
    for (const [index, response] of firstAttempt.entries()) {
      expect([200, 202]).toContain(response.status);
      const finalized =
        response.status === 202
          ? await sendUpdate(
              raceSender,
              successEvidence,
              raceIds[index][0],
              raceIds[index][1],
            )
          : response;
      expect(finalized.status).toBe(200);
      expect(finalized.body).toMatchObject({ view: "order_detail" });
    }

    const replay = await sendUpdate(
      raceSender,
      successEvidence,
      9623013,
      "retry-962301-c",
    );
    expect(replay.status).toBe(200);
    const distinctCharge = await sendUpdate(
      raceSender,
      {
        ...successEvidence,
        telegram_payment_charge_id: "charge-962301-other",
      },
      9623014,
      "retry-962301-d",
    );
    expect(distinctCharge.status).toBe(200);

    const raceReceipts = await client.query(
      `SELECT count(*)::int AS count,
              (SELECT count(*)::int FROM payments_paymentreceipt
               WHERE obligation_id = att.obligation_id) AS obligation_count
       FROM payments_paymentreceipt r
       JOIN payments_paymentattempt att ON att.id = r.attempt_id
       WHERE r.telegram_payment_charge_id = $1
       GROUP BY att.obligation_id`,
      ["charge-962301"],
    );
    expect(raceReceipts.rows).toEqual([{ count: 1, obligation_count: 1 }]);
    const raceObligationReceipts = await client.query(
      `SELECT count(*)::int AS count FROM payments_paymentreceipt
       WHERE obligation_id = (
         SELECT obligation_id FROM payments_paymentattempt WHERE reference = $1
       )`,
      [race.attemptReference],
    );
    expect(raceObligationReceipts.rows).toEqual([{ count: 1 }]);
    const raceState = await client.query(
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
      [race.attemptReference],
    );
    expect(raceState.rows).toEqual([
      {
        order_state: "awaiting_review",
        attempt_status: "settled",
        obligation_status: "paid",
        allocation_status: "spent",
      },
    ]);
    const raceLedger = await client.query(
      `SELECT amount FROM wallet_walletledgerentry
       WHERE customer_id = $1 ORDER BY id`,
      [race.customerId],
    );
    expect(raceLedger.rows.map((row) => row.amount)).toEqual([100, -100]);

    const retry = await seedStartedDeposit(retrySender, "962302");
    const retryEvidence = {
      kind: "successful_payment",
      currency: "XTR",
      total_amount: 325,
      invoice_payload: retry.payload,
      telegram_payment_charge_id: "charge-962302",
      provider_payment_charge_id: "provider-962302",
    };
    await client.query(
      `CREATE OR REPLACE FUNCTION fail_settlement_962302()
       RETURNS trigger AS $$
       BEGIN
         RAISE EXCEPTION 'injected settlement failure';
       END;
       $$ LANGUAGE plpgsql`,
    );
    await client.query(
      `CREATE TRIGGER fail_settlement_962302
       BEFORE UPDATE ON payments_paymentobligation
       FOR EACH ROW EXECUTE FUNCTION fail_settlement_962302()`,
    );
    const failed = await sendUpdate(
      retrySender,
      retryEvidence,
      9623021,
      "retry-962302",
    );
    expect(failed.status).toBe(503);
    expect(failed.body).toMatchObject({ reason: "temporary_failure" });

    const afterFailure = await client.query(
      `SELECT ord.state AS order_state,
              att.status AS attempt_status,
              ob.status AS obligation_status,
              al.status AS allocation_status,
              (SELECT count(*)::int FROM payments_paymentreceipt
               WHERE attempt_id = att.id) AS receipt_count
       FROM payments_paymentattempt att
       JOIN payments_paymentobligation ob ON ob.id = att.obligation_id
       JOIN quotes_quote q ON q.id = ob.quote_id
       JOIN orders_order ord ON ord.id = q.order_id
       JOIN wallet_walletallocation al ON al.attempt_reference = att.reference
       WHERE att.reference = $1`,
      [retry.attemptReference],
    );
    expect(afterFailure.rows).toEqual([
      {
        order_state: "awaiting_deposit",
        attempt_status: "active",
        obligation_status: "unpaid",
        allocation_status: "allocated",
        receipt_count: 0,
      },
    ]);
    const ledgerAfterFailure = await client.query(
      `SELECT amount FROM wallet_walletledgerentry
       WHERE customer_id = $1 ORDER BY id`,
      [retry.customerId],
    );
    expect(ledgerAfterFailure.rows.map((row) => row.amount)).toEqual([100]);
    const reservationAfterFailure = await client.query(
      `SELECT amount_due, stars_due FROM wallet_walletreservation
       WHERE attempt_reference = $1`,
      [retry.attemptReference],
    );
    expect(reservationAfterFailure.rows).toEqual([
      { amount_due: 425, stars_due: 325 },
    ]);

    await client.query(
      "DROP TRIGGER fail_settlement_962302 ON payments_paymentobligation",
    );
    await client.query("DROP FUNCTION fail_settlement_962302()");
    const retried = await sendUpdate(
      retrySender,
      retryEvidence,
      9623021,
      "retry-962302",
    );
    expect(retried.status).toBe(200);
    expect(retried.body).toMatchObject({ view: "order_detail" });

    const afterRetry = await client.query(
      `SELECT ord.state AS order_state,
              att.status AS attempt_status,
              ob.status AS obligation_status,
              al.status AS allocation_status,
              (SELECT count(*)::int FROM payments_paymentreceipt
               WHERE attempt_id = att.id) AS receipt_count
       FROM payments_paymentattempt att
       JOIN payments_paymentobligation ob ON ob.id = att.obligation_id
       JOIN quotes_quote q ON q.id = ob.quote_id
       JOIN orders_order ord ON ord.id = q.order_id
       JOIN wallet_walletallocation al ON al.attempt_reference = att.reference
       WHERE att.reference = $1`,
      [retry.attemptReference],
    );
    expect(afterRetry.rows).toEqual([
      {
        order_state: "awaiting_review",
        attempt_status: "settled",
        obligation_status: "paid",
        allocation_status: "spent",
        receipt_count: 1,
      },
    ]);
    const ledgerAfterRetry = await client.query(
      `SELECT amount FROM wallet_walletledgerentry
       WHERE customer_id = $1 ORDER BY id`,
      [retry.customerId],
    );
    expect(ledgerAfterRetry.rows.map((row) => row.amount)).toEqual([
      100, -100,
    ]);
  } finally {
    await client.query(
      "DROP TRIGGER IF EXISTS fail_settlement_962302 ON payments_paymentobligation",
    );
    await client.query(
      "DROP FUNCTION IF EXISTS fail_settlement_962302()",
    );
    await client.end();
  }
}, 30_000);
