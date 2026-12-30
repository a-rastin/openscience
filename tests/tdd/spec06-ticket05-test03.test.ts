import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("A verified XTR Final Payment settles after membership lapses and leaves one pending release request", async () => {
  const state = readHarnessState();
  const senderId = "965301";
  const reference = "opaque-order-965301";
  const documentReference = `archive-${senderId}`;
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
    body: Record<string, unknown>,
    updateId?: number,
    retryKey?: string,
  ) => {
    const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${state.botApiToken}`,
        "Content-Type": "application/json",
        "X-Telegram-Sender-Id": senderId,
        ...(retryKey === undefined ? {} : { "Idempotency-Key": retryKey }),
      },
      body: JSON.stringify({
        display_name: `مشتری ${senderId}`,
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
    await control("PUT", { memberships: { [senderId]: { status: "member" } } });
    expect(
      (await sendUpdate({ kind: "message", text: "/start" })).status,
    ).toBe(200);
    const customer = await client.query(
      "SELECT id::int AS id FROM access_customer WHERE telegram_id = $1",
      [senderId],
    );
    const customerId = customer.rows[0].id as number;

    const order = await client.query(
      `INSERT INTO orders_order
         (customer_id, reference, title, researcher_name, offering, state,
          intake_completed, version)
       VALUES ($1, $2, 'پروپوزال فوری', 'پژوهشگر', 'thesis_proposal',
               'ready_for_final_payment', TRUE, 2)
       RETURNING id::int AS id`,
      [customerId, reference],
    );
    const orderId = order.rows[0].id as number;
    const quote = await client.query(
      `INSERT INTO quotes_quote (order_id, option, total, duration)
       VALUES ($1, 'rush', 850, 3)
       RETURNING id::int AS id`,
      [orderId],
    );
    const obligations = await client.query(
      `INSERT INTO payments_paymentobligation (quote_id, kind, amount, status)
       VALUES ($1, 'deposit', 425, 'paid'),
              ($1, 'final_payment', 425, 'unpaid')
       RETURNING id::int AS id, kind`,
      [quote.rows[0].id],
    );
    const finalObligationId = obligations.rows.find(
      (row) => row.kind === "final_payment",
    ).id as number;
    await client.query(
      `INSERT INTO orders_filereference
         (order_id, reference, purpose, available, storage_path, checksum, size)
       VALUES ($1, $2, 'archive', TRUE, '/private/archive-965301', 'def456', 64)`,
      [orderId, documentReference],
    );
    const grant = await client.query(
      `INSERT INTO wallet_walletgrant
         (customer_id, source_reference, amount, offering_scope, created_at)
       VALUES ($1, $2, 100, '[]'::jsonb, $3)
       RETURNING id::int AS id`,
      [customerId, `discount:FINALREMAINDER-${senderId}`, "2026-12-01T09:00:00Z"],
    );
    await client.query(
      `INSERT INTO wallet_walletledgerentry
         (customer_id, grant_id, amount, created_at)
       VALUES ($1, $2, 100, $3)`,
      [customerId, grant.rows[0].id, "2026-12-01T09:00:00Z"],
    );

    const started = await sendUpdate({
      kind: "callback",
      text: `pay:final_payment:${reference}`,
    });
    expect(started.status).toBe(200);
    expect(started.body.funding).toEqual({
      amount_due: 425,
      credit_applied: 100,
      external_amount: 325,
    });
    const attemptReference = started.body.attempt.reference as string;
    const payload = started.body.invoice.payload as string;
    const approved = await sendUpdate(
      {
        kind: "pre_checkout_query",
        id: "pre-965301",
        currency: "XTR",
        total_amount: 325,
        invoice_payload: payload,
      },
      9653011,
    );
    expect(approved.status).toBe(200);
    expect(approved.body).toEqual({ ok: true });

    const beforeSuccess = await client.query(
      `SELECT ord.state AS order_state,
              att.status AS attempt_status,
              ob.status AS obligation_status,
              al.status AS allocation_status,
              (SELECT count(*)::int FROM payments_paymentreceipt
               WHERE customer_id = $2) AS receipt_count,
              (SELECT count(*)::int FROM outbox_outboxwork
               WHERE payload->>'order_reference' = $3) AS release_count
       FROM payments_paymentattempt att
       JOIN payments_paymentobligation ob ON ob.id = att.obligation_id
       JOIN quotes_quote q ON q.id = ob.quote_id
       JOIN orders_order ord ON ord.id = q.order_id
       JOIN wallet_walletallocation al ON al.attempt_reference = att.reference
       WHERE att.reference = $1`,
      [attemptReference, customerId, reference],
    );
    expect(beforeSuccess.rows).toEqual([
      {
        order_state: "ready_for_final_payment",
        attempt_status: "active",
        obligation_status: "unpaid",
        allocation_status: "allocated",
        receipt_count: 0,
        release_count: 0,
      },
    ]);

    await control("PUT", { memberships: { [senderId]: { status: "left" } } });
    const successEvidence = {
      kind: "successful_payment",
      currency: "XTR",
      total_amount: 325,
      invoice_payload: payload,
      telegram_payment_charge_id: "charge-965301",
      provider_payment_charge_id: "provider-965301",
    };
    const settled = await sendUpdate(
      successEvidence,
      9653012,
      "retry-965301-a",
    );
    expect(settled.status).toBe(200);
    expect(settled.body).toMatchObject({
      view: "order_detail",
      message: expect.stringMatching(persian),
    });
    expect(String(settled.body.message)).toContain(
      "پرداخت‌شده، در انتظار تحویل",
    );

    const receipt = await client.query(
      `SELECT customer_id::int AS customer_id,
              obligation_id::int AS obligation_id,
              attempt_id::int AS attempt_id,
              purpose, currency, amount, credit_applied, invoice_payload,
              telegram_payment_charge_id, provider_payment_charge_id, evidence
       FROM payments_paymentreceipt
       WHERE telegram_payment_charge_id = $1`,
      ["charge-965301"],
    );
    expect(receipt.rows).toHaveLength(1);
    expect(receipt.rows[0]).toMatchObject({
      customer_id: customerId,
      obligation_id: finalObligationId,
      purpose: "final_payment",
      currency: "XTR",
      amount: 325,
      credit_applied: 100,
      invoice_payload: payload,
      telegram_payment_charge_id: "charge-965301",
      provider_payment_charge_id: "provider-965301",
    });
    const attemptRow = await client.query(
      `SELECT id::int AS id, status, obligation_id::int AS obligation_id
       FROM payments_paymentattempt WHERE reference = $1`,
      [attemptReference],
    );
    expect(attemptRow.rows[0]).toEqual({
      id: receipt.rows[0].attempt_id,
      status: "settled",
      obligation_id: finalObligationId,
    });

    const effects = await client.query(
      `SELECT ord.state AS order_state, ord.revision_confirmed_at, ord.revision_due_at,
              ob.status AS obligation_status,
              al.status AS allocation_status,
              (SELECT count(*)::int FROM outbox_outboxwork
               WHERE payload->>'order_reference' = $2) AS release_count
       FROM orders_order ord
       JOIN quotes_quote q ON q.order_id = ord.id
       JOIN payments_paymentobligation ob ON ob.quote_id = q.id
       JOIN payments_paymentattempt att ON att.obligation_id = ob.id
       JOIN wallet_walletallocation al ON al.attempt_reference = att.reference
       WHERE ord.id = $1 AND ob.kind = 'final_payment'`,
      [orderId, reference],
    );
    expect(effects.rows).toEqual([
      {
        order_state: "paid_awaiting_delivery",
        revision_confirmed_at: null,
        revision_due_at: null,
        obligation_status: "paid",
        allocation_status: "spent",
        release_count: 1,
      },
    ]);
    const ledger = await client.query(
      `SELECT amount FROM wallet_walletledgerentry
       WHERE customer_id = $1 ORDER BY id`,
      [customerId],
    );
    expect(ledger.rows.map((row) => row.amount)).toEqual([100, -100]);
    const work = await client.query(
      `SELECT work_type, status, effect_key, target_version, payload,
              attempt_count, completed_at
       FROM outbox_outboxwork
       WHERE effect_key = $1`,
      [`release:${reference}:v2`],
    );
    expect(work.rows).toHaveLength(1);
    expect(work.rows[0]).toMatchObject({
      work_type: "file_release",
      status: "pending",
      target_version: 2,
      payload: {
        order_reference: reference,
        telegram_id: Number(senderId),
        document_reference: documentReference,
      },
      attempt_count: 0,
      completed_at: null,
    });
    const telegram = await (
      await fetch(`${state.telegramApiBaseUrl}/__control`)
    ).json();
    expect(telegram.documents).toEqual([]);

    const restart = await fetch(
      `${state.telegramApiBaseUrl}/__control/restart-server`,
      { method: "POST" },
    );
    expect(restart.status).toBe(200);
    const replay = await sendUpdate(
      successEvidence,
      9653013,
      "retry-965301-b",
    );
    expect(replay.status).toBe(200);
    expect(replay.body).toMatchObject({ view: "order_detail" });
    const counts = await client.query(
      `SELECT (SELECT count(*)::int FROM payments_paymentreceipt
               WHERE customer_id = $1) AS receipts,
              (SELECT count(*)::int FROM payments_paymentattempt
               WHERE customer_id = $1) AS attempts,
              (SELECT count(*)::int FROM outbox_outboxwork
               WHERE payload->>'order_reference' = $2) AS releases,
              (SELECT count(*)::int FROM wallet_walletledgerentry
               WHERE customer_id = $1) AS ledger_entries`,
      [customerId, reference],
    );
    expect(counts.rows).toEqual([
      { receipts: 1, attempts: 1, releases: 1, ledger_entries: 2 },
    ]);
  } finally {
    await client.end();
  }
}, 30_000);
