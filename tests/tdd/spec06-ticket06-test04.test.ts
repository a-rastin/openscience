import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Revision fee replay changes nothing and a distinct charge enters reconciliation without other payment effects", async () => {
  const state = readHarnessState();
  const sender = "966401";
  const inviter = "966402";
  const reference = "revision-fee-966401";
  const orderReference = "order-966401";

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
    target: string,
    body: Record<string, unknown>,
    updateId?: number,
    retryKey?: string,
  ) => {
    const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${state.botApiToken}`,
        "Content-Type": "application/json",
        "X-Telegram-Sender-Id": target,
        ...(retryKey === undefined ? {} : { "Idempotency-Key": retryKey }),
      },
      body: JSON.stringify({
        display_name: `مشتری ${target}`,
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
    await control("PUT", {
      memberships: {
        [sender]: { status: "member" },
        [inviter]: { status: "member" },
      },
    });
    for (const target of [sender, inviter]) {
      expect(
        (await sendUpdate(target, { kind: "message", text: "/start" })).status,
      ).toBe(200);
    }
    const customerIdFor = async (target: string) => {
      const result = await client.query(
        "SELECT id::int AS id FROM access_customer WHERE telegram_id = $1",
        [target],
      );
      return result.rows[0].id as number;
    };
    const customerId = await customerIdFor(sender);
    const inviterId = await customerIdFor(inviter);
    await client.query(
      `INSERT INTO referrals_invitation (inviter_id, invited_id, created_at)
       VALUES ($1, $2, NOW())`,
      [inviterId, customerId],
    );

    const order = await client.query(
      `INSERT INTO orders_order
         (customer_id, reference, title, researcher_name, offering, state,
          intake_completed)
       VALUES ($1, $2, 'پایان‌نامه', 'پژوهشگر', 'thesis_writing',
               'delivered', TRUE)
       RETURNING id::int AS id`,
      [customerId, orderReference],
    );
    const orderId = order.rows[0].id as number;
    const quote = await client.query(
      `INSERT INTO quotes_quote (order_id, option, total, duration)
       VALUES ($1, 'standard', 600, 7)
       RETURNING id::int AS id`,
      [orderId],
    );
    await client.query(
      `INSERT INTO payments_paymentobligation (quote_id, kind, amount, status)
       VALUES ($1, 'deposit', 300, 'paid'),
              ($1, 'final_payment', 300, 'paid')`,
      [quote.rows[0].id],
    );
    const revision = await client.query(
      `INSERT INTO revisions_revision (order_id, reference, fee, status)
       VALUES ($1, $2, 100, 'awaiting_fee')
       RETURNING id::int AS id`,
      [orderId, reference],
    );
    const revisionId = revision.rows[0].id as number;
    const grant = await client.query(
      `INSERT INTO wallet_walletgrant
         (customer_id, source_reference, amount, offering_scope, created_at)
       VALUES ($1, $2, 500, '[]'::jsonb, '2026-12-01T09:00:00Z')
       RETURNING id::int AS id`,
      [customerId, `discount:REVISIONSIDE-${sender}`],
    );
    await client.query(
      `INSERT INTO wallet_walletledgerentry
         (customer_id, grant_id, amount, created_at)
       VALUES ($1, $2, 500, '2026-12-01T09:00:00Z')`,
      [customerId, grant.rows[0].id],
    );

    const started = await sendUpdate(sender, {
      kind: "callback",
      text: `pay:revision_fee:${reference}`,
    });
    expect(started.status).toBe(200);
    const payload = started.body.invoice.payload as string;
    const approved = await sendUpdate(
      sender,
      {
        kind: "pre_checkout_query",
        id: "pre-966401",
        currency: "XTR",
        total_amount: 100,
        invoice_payload: payload,
      },
      9664011,
    );
    expect(approved.body).toEqual({ ok: true });
    const settled = await sendUpdate(
      sender,
      {
        kind: "successful_payment",
        currency: "XTR",
        total_amount: 100,
        invoice_payload: payload,
        telegram_payment_charge_id: "charge-966401",
        provider_payment_charge_id: "provider-966401",
      },
      9664012,
      "retry-966401-a",
    );
    expect(settled.status).toBe(200);
    expect(settled.body).toMatchObject({
      view: "revision_fee",
      revision: {
        reference,
        order_reference: orderReference,
        fee: 100,
        status: "awaiting_confirmation",
      },
    });

    const snapshot = async () => {
      const result = await client.query(
        `SELECT
           (SELECT count(*)::int FROM payments_paymentreceipt
            WHERE customer_id = $1) AS receipts,
           (SELECT count(*)::int FROM payments_paymentattempt
            WHERE customer_id = $1 AND status = 'settled') AS settled_attempts,
           (SELECT count(*)::int FROM payments_paymentevent
            WHERE customer_id = $1) AS events,
           (SELECT count(*)::int FROM payments_paymentreconciliationcase
            WHERE customer_id = $1) AS cases,
           (SELECT status FROM revisions_revision WHERE id = $2) AS revision_status,
           (SELECT fee_settled_at IS NOT NULL FROM revisions_revision
            WHERE id = $2) AS fee_settled,
           (SELECT state FROM orders_order WHERE id = $3) AS order_state,
           (SELECT count(*)::int FROM payments_paymentobligation ob
            JOIN quotes_quote q ON q.id = ob.quote_id
            WHERE q.order_id = $3) AS order_obligations,
           (SELECT count(*)::int FROM payments_paymentobligation ob
            JOIN quotes_quote q ON q.id = ob.quote_id
            WHERE q.order_id = $3 AND ob.status = 'paid') AS paid_obligations,
           (SELECT count(*)::int FROM wallet_walletgrant
            WHERE customer_id = $1) AS customer_grants,
           (SELECT coalesce(sum(amount), 0)::int FROM wallet_walletledgerentry
            WHERE customer_id = $1) AS customer_ledger_total,
           (SELECT count(*)::int FROM wallet_walletreservation
            WHERE customer_id = $1) AS reservations,
           (SELECT count(*)::int FROM wallet_walletallocation al
            JOIN payments_paymentattempt att
              ON att.reference = al.attempt_reference
            WHERE att.customer_id = $1) AS allocations,
           (SELECT count(*)::int FROM referrals_reward
            WHERE inviter_id = $4) AS referral_rewards,
           (SELECT count(*)::int FROM wallet_walletgrant
            WHERE customer_id = $4) AS inviter_grants,
           (SELECT count(*)::int FROM outbox_outboxwork
            WHERE payload->>'order_reference' = $5) AS release_requests`,
        [customerId, revisionId, orderId, inviterId, orderReference],
      );
      return result.rows[0];
    };

    const expectedEffects = {
      receipts: 1,
      settled_attempts: 1,
      events: 1,
      cases: 0,
      revision_status: "awaiting_confirmation",
      fee_settled: true,
      order_state: "delivered",
      order_obligations: 2,
      paid_obligations: 2,
      customer_grants: 1,
      customer_ledger_total: 500,
      reservations: 0,
      allocations: 0,
      referral_rewards: 0,
      inviter_grants: 0,
      release_requests: 0,
    };
    expect(await snapshot()).toEqual(expectedEffects);

    const replay = await sendUpdate(
      sender,
      {
        kind: "successful_payment",
        currency: "XTR",
        total_amount: 100,
        invoice_payload: payload,
        telegram_payment_charge_id: "charge-966401",
        provider_payment_charge_id: "provider-966401",
      },
      9664013,
      "retry-966401-b",
    );
    expect(replay.status).toBe(200);
    expect(replay.body).toEqual(settled.body);
    expect(await snapshot()).toEqual(expectedEffects);

    const distinctCharge = await sendUpdate(
      sender,
      {
        kind: "successful_payment",
        currency: "XTR",
        total_amount: 100,
        invoice_payload: payload,
        telegram_payment_charge_id: "charge-966401-extra",
        provider_payment_charge_id: "provider-966401-extra",
      },
      9664014,
      "retry-966401-c",
    );
    expect(distinctCharge.status).toBe(200);
    expect(await snapshot()).toEqual({
      ...expectedEffects,
      events: 2,
      cases: 1,
    });
    const cases = await client.query(
      `SELECT kind, reason, status, purpose, amount::int AS amount,
              currency, invoice_payload, telegram_payment_charge_id
       FROM payments_paymentreconciliationcase
       WHERE customer_id = $1`,
      [customerId],
    );
    expect(cases.rows).toEqual([
      {
        kind: "conflicting_payment",
        reason: "revision_fee_already_settled",
        status: "pending",
        purpose: "revision_fee",
        amount: 100,
        currency: "XTR",
        invoice_payload: payload,
        telegram_payment_charge_id: "charge-966401-extra",
      },
    ]);
  } finally {
    await client.end();
  }
}, 30_000);
