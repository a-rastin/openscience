import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Revision fee replay records one receipt and settlement while a conflicting charge enters reconciliation without other effects", async () => {
  const state = readHarnessState();
  const sender = "101205";
  const inviter = "101206";
  const orderReference = "revision-replay-101205";
  const submittedAt = "2026-10-01T12:00:00Z";
  const firstSendAt = "2026-08-01T08:30:00Z";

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
    await control("PUT", { now: submittedAt });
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
    const grant = await client.query(
      `INSERT INTO wallet_walletgrant
         (customer_id, source_reference, amount, offering_scope, created_at)
       VALUES ($1, $2, 500, '[]'::jsonb, $3)
       RETURNING id::int AS id`,
      [customerId, `discount:REVISION-SIDE-${sender}`, submittedAt],
    );
    await client.query(
      `INSERT INTO wallet_walletledgerentry
         (customer_id, grant_id, amount, created_at)
       VALUES ($1, $2, 500, $3)`,
      [customerId, grant.rows[0].id, submittedAt],
    );
    const order = await client.query(
      `INSERT INTO orders_order
         (customer_id, reference, title, researcher_name, offering, state,
          intake_completed, version)
       VALUES ($1, $2, 'پایان‌نامه', 'پژوهشگر', 'thesis', 'delivered', TRUE, 2)
       RETURNING id::int AS id`,
      [customerId, orderReference],
    );
    const orderId = order.rows[0].id as number;
    const quote = await client.query(
      `INSERT INTO quotes_quote (order_id, option, total, duration)
       VALUES ($1, 'rush', 700, 3)
       RETURNING id::int AS id`,
      [orderId],
    );
    await client.query(
      `INSERT INTO payments_paymentobligation (quote_id, kind, amount, status)
       VALUES ($1, 'deposit', 350, 'paid'),
              ($1, 'final_payment', 350, 'paid')`,
      [quote.rows[0].id],
    );
    const archive = await client.query(
      `INSERT INTO orders_filereference
         (order_id, reference, purpose, available, version)
       VALUES ($1, $2, 'archive', TRUE, 2)
       RETURNING id::int AS id`,
      [orderId, `archive-${orderReference}`],
    );
    await client.query(
      `INSERT INTO orders_deliverysend
         (order_id, file_reference_id, version, recipient_telegram_id,
          message_id, sent_at)
       VALUES ($1, $2, 2, $3, 604, $4)`,
      [orderId, archive.rows[0].id, Number(sender), firstSendAt],
    );

    const submitted = await sendUpdate(
      sender,
      {
        kind: "callback",
        text: `revision:submit:${orderReference}`,
        revision_text: "اصلاحیه پرداختی",
      },
      "spec10-02-replay-submit",
    );
    expect(submitted.status).toBe(200);
    const revisionReference = submitted.body.reference as string;
    const revisionRow = await client.query(
      "SELECT id::int AS id FROM revisions_revision WHERE reference = $1",
      [revisionReference],
    );
    const revisionId = revisionRow.rows[0].id as number;

    const started = await sendUpdate(sender, {
      kind: "callback",
      text: `pay:revision_fee:${revisionReference}`,
    });
    expect(started.status).toBe(200);
    const payload = started.body.invoice.payload as string;
    const attemptReference = started.body.attempt.reference as string;
    const approved = await sendUpdate(sender, {
      kind: "pre_checkout_query",
      id: "pre-revision-replay-101205",
      currency: "XTR",
      total_amount: 350,
      invoice_payload: payload,
    });
    expect(approved.status).toBe(200);
    expect(approved.body).toEqual({ ok: true });

    const evidence = {
      kind: "successful_payment",
      currency: "XTR",
      total_amount: 350,
      invoice_payload: payload,
      telegram_payment_charge_id: "charge-revision-101205",
      provider_payment_charge_id: "provider-revision-101205",
    };
    const settled = await sendUpdate(sender, evidence, "spec10-02-replay-a");
    expect(settled.status).toBe(200);
    expect(settled.body).toMatchObject({
      view: "revision_fee",
      revision: {
        reference: revisionReference,
        order_reference: orderReference,
        fee: 350,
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
           (SELECT version FROM orders_order WHERE id = $3) AS order_version,
           (SELECT title FROM orders_order WHERE id = $3) AS order_title,
           (SELECT option FROM quotes_quote WHERE order_id = $3) AS quote_option,
           (SELECT total FROM quotes_quote WHERE order_id = $3) AS quote_total,
           (SELECT duration FROM quotes_quote WHERE order_id = $3) AS quote_duration,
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
            JOIN wallet_walletgrant g ON g.id = al.grant_id
            WHERE g.customer_id = $1) AS allocations,
           (SELECT count(*)::int FROM referrals_reward
            WHERE inviter_id = $4) AS referral_rewards,
           (SELECT count(*)::int FROM wallet_walletgrant
            WHERE customer_id = $4) AS inviter_grants,
           (SELECT count(*)::int FROM outbox_outboxwork
            WHERE work_type = 'file_release'
              AND payload->>'order_reference' = $5) AS release_requests,
           (SELECT count(*)::int FROM outbox_outboxwork) AS outbox_work,
           (SELECT revision_confirmed_at FROM orders_order WHERE id = $3) AS revision_confirmed_at,
           (SELECT revision_due_at FROM orders_order WHERE id = $3) AS revision_due_at
        `,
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
      order_version: 2,
      order_title: "پایان‌نامه",
      quote_option: "rush",
      quote_total: 700,
      quote_duration: 3,
      order_obligations: 2,
      paid_obligations: 2,
      customer_grants: 1,
      customer_ledger_total: 500,
      reservations: 0,
      allocations: 0,
      referral_rewards: 0,
      inviter_grants: 0,
      release_requests: 0,
      outbox_work: 0,
      revision_confirmed_at: null,
      revision_due_at: null,
    };
    expect(await snapshot()).toEqual(expectedEffects);
    const receipt = await client.query(
      `SELECT purpose, amount, credit_applied, obligation_id,
              telegram_payment_charge_id
       FROM payments_paymentreceipt WHERE attempt_id = (
         SELECT id FROM payments_paymentattempt WHERE reference = $1
       )`,
      [attemptReference],
    );
    expect(receipt.rows).toEqual([
      {
        purpose: "revision_fee",
        amount: 350,
        credit_applied: 0,
        obligation_id: null,
        telegram_payment_charge_id: "charge-revision-101205",
      },
    ]);

    const replay = await sendUpdate(sender, evidence, "spec10-02-replay-b");
    expect(replay.status).toBe(200);
    expect(replay.body).toEqual(settled.body);
    expect(await snapshot()).toEqual(expectedEffects);

    const conflicting = await sendUpdate(
      sender,
      {
        ...evidence,
        telegram_payment_charge_id: "charge-revision-101205-extra",
        provider_payment_charge_id: "provider-revision-101205-extra",
      },
      "spec10-02-replay-c",
    );
    expect(conflicting.status).toBe(200);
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
        amount: 350,
        currency: "XTR",
        invoice_payload: payload,
        telegram_payment_charge_id: "charge-revision-101205-extra",
      },
    ]);
  } finally {
    await client.end();
  }
}, 60_000);
