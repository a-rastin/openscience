import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("A fully credit-funded Final Payment settles directly and queues one version-bound release request", async () => {
  const state = readHarnessState();
  const senderId = "965201";
  const reference = "opaque-order-965201";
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
               'ready_for_final_payment', TRUE, 3)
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
    await client.query(
      `INSERT INTO payments_paymentobligation (quote_id, kind, amount, status)
       VALUES ($1, 'deposit', 425, 'paid'),
              ($1, 'final_payment', 425, 'unpaid')`,
      [quote.rows[0].id],
    );
    await client.query(
      `INSERT INTO orders_filereference
         (order_id, reference, purpose, available, storage_path, checksum, size)
       VALUES ($1, $2, 'archive', TRUE, '/private/archive-965201', 'abc123', 42)`,
      [orderId, documentReference],
    );
    const grant = await client.query(
      `INSERT INTO wallet_walletgrant
         (customer_id, source_reference, amount, offering_scope, created_at)
       VALUES ($1, $2, 425, '[]'::jsonb, $3)
       RETURNING id::int AS id`,
      [customerId, `discount:DIRECT425-${senderId}`, "2026-12-01T09:00:00Z"],
    );
    await client.query(
      `INSERT INTO wallet_walletledgerentry
         (customer_id, grant_id, amount, created_at)
       VALUES ($1, $2, 425, $3)`,
      [customerId, grant.rows[0].id, "2026-12-01T09:00:00Z"],
    );

    const started = await sendUpdate(
      { kind: "callback", text: `pay:final_payment:${reference}` },
      9652011,
      "direct-final-a",
    );
    expect(started.status).toBe(200);
    expect(started.body).toMatchObject({
      view: "order_detail",
      message: expect.stringMatching(persian),
    });
    expect(started.body.invoice).toBeUndefined();
    expect(String(started.body.message)).toContain(
      "پرداخت‌شده، در انتظار تحویل",
    );

    const assertSettled = async () => {
      const attempt = await client.query(
        `SELECT att.status, att.invoice_payload, att.credit_applied,
                att.external_amount, ob.kind, ob.status AS obligation_status
         FROM payments_paymentattempt att
         JOIN payments_paymentobligation ob ON ob.id = att.obligation_id
         WHERE att.customer_id = $1`,
        [customerId],
      );
      expect(attempt.rows).toEqual([
        {
          status: "settled",
          invoice_payload: null,
          credit_applied: 425,
          external_amount: 0,
          kind: "final_payment",
          obligation_status: "paid",
        },
      ]);
      const orderRow = await client.query(
        `SELECT state, version, revision_confirmed_at, revision_due_at
         FROM orders_order WHERE id = $1`,
        [orderId],
      );
      expect(orderRow.rows).toEqual([
        {
          state: "paid_awaiting_delivery",
          version: 3,
          revision_confirmed_at: null,
          revision_due_at: null,
        },
      ]);
      const allocations = await client.query(
        `SELECT amount, status FROM wallet_walletallocation
         WHERE attempt_reference = (
           SELECT reference FROM payments_paymentattempt
           WHERE customer_id = $1
         )`,
        [customerId],
      );
      expect(allocations.rows).toEqual([{ amount: 425, status: "spent" }]);
      const ledger = await client.query(
        `SELECT amount FROM wallet_walletledgerentry
         WHERE customer_id = $1 ORDER BY id`,
        [customerId],
      );
      expect(ledger.rows.map((row) => row.amount)).toEqual([425, -425]);
      const receipts = await client.query(
        `SELECT count(*)::int AS count FROM payments_paymentreceipt
         WHERE customer_id = $1`,
        [customerId],
      );
      expect(receipts.rows).toEqual([{ count: 0 }]);
      const work = await client.query(
        `SELECT work_type, status, effect_key, target_version, payload,
                attempt_count, completed_at
         FROM outbox_outboxwork
         WHERE effect_key = $1`,
        [`release:${reference}:v3`],
      );
      expect(work.rows).toHaveLength(1);
      expect(work.rows[0]).toMatchObject({
        work_type: "file_release",
        status: "pending",
        target_version: 3,
        payload: {
          order_reference: reference,
          telegram_id: Number(senderId),
          document_reference: documentReference,
        },
        attempt_count: 0,
        completed_at: null,
      });
    };

    await assertSettled();
    const telegram = await (
      await fetch(`${state.telegramApiBaseUrl}/__control`)
    ).json();
    expect(telegram.documents).toEqual([]);

    const retried = await sendUpdate(
      { kind: "callback", text: `pay:final_payment:${reference}` },
      9652012,
      "direct-final-b",
    );
    expect(retried.status).toBe(200);
    expect(retried.body).toMatchObject({ view: "order_detail" });
    expect(retried.body.invoice).toBeUndefined();
    await assertSettled();
    const counts = await client.query(
      `SELECT (SELECT count(*)::int FROM payments_paymentattempt
               WHERE customer_id = $1) AS attempts,
              (SELECT count(*)::int FROM outbox_outboxwork
               WHERE payload->>'order_reference' = $2) AS release_requests`,
      [customerId, reference],
    );
    expect(counts.rows).toEqual([{ attempts: 1, release_requests: 1 }]);
  } finally {
    await client.end();
  }
}, 30_000);
