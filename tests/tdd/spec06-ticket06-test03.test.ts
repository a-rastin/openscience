import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Revision fee approval stays unpaid and verified success settles fee and receipt atomically without confirmation", async () => {
  const state = readHarnessState();
  const sender = "966301";
  const reference = "revision-fee-966301";
  const orderReference = "order-966301";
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

  try {
    await control("PUT", { memberships: { [sender]: { status: "member" } } });
    expect(
      (await sendUpdate({ kind: "message", text: "/start" })).status,
    ).toBe(200);
    const customer = await client.query(
      "SELECT id::int AS id FROM access_customer WHERE telegram_id = $1",
      [sender],
    );
    const customerId = customer.rows[0].id as number;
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
    const revision = await client.query(
      `INSERT INTO revisions_revision (order_id, reference, fee, status)
       VALUES ($1, $2, 100, 'awaiting_fee')
       RETURNING id::int AS id`,
      [orderId, reference],
    );
    const revisionId = revision.rows[0].id as number;

    const started = await sendUpdate({
      kind: "callback",
      text: `pay:revision_fee:${reference}`,
    });
    expect(started.status).toBe(200);
    const attemptReference = started.body.attempt.reference as string;
    const payload = started.body.invoice.payload as string;
    const approved = await sendUpdate(
      {
        kind: "pre_checkout_query",
        id: "pre-966301",
        currency: "XTR",
        total_amount: 100,
        invoice_payload: payload,
      },
      9663011,
    );
    expect(approved.status).toBe(200);
    expect(approved.body).toEqual({ ok: true });

    const afterApproval = await client.query(
      `SELECT rev.fee, rev.status, rev.fee_settled_at,
              att.status AS attempt_status,
              att.approved_at IS NOT NULL AS attempt_approved,
              (SELECT count(*)::int FROM payments_paymentreceipt
               WHERE customer_id = $2) AS receipt_count,
              ord.state AS order_state,
              ord.revision_confirmed_at, ord.revision_due_at
       FROM revisions_revision rev
       JOIN orders_order ord ON ord.id = rev.order_id
       JOIN payments_paymentattempt att ON att.revision_id = rev.id
       WHERE rev.id = $1`,
      [revisionId, customerId],
    );
    expect(afterApproval.rows).toEqual([
      {
        fee: 100,
        status: "awaiting_fee",
        fee_settled_at: null,
        attempt_status: "active",
        attempt_approved: true,
        receipt_count: 0,
        order_state: "delivered",
        revision_confirmed_at: null,
        revision_due_at: null,
      },
    ]);

    const evidence = {
      kind: "successful_payment",
      currency: "XTR",
      total_amount: 100,
      invoice_payload: payload,
      telegram_payment_charge_id: "charge-966301",
      provider_payment_charge_id: "provider-966301",
    };
    await client.query(
      `CREATE OR REPLACE FUNCTION fail_revision_settle_966301()
       RETURNS trigger AS $$
       BEGIN
         IF NEW.reference = '${reference}' THEN
           RAISE EXCEPTION 'injected revision settlement failure';
         END IF;
         RETURN NEW;
       END;
       $$ LANGUAGE plpgsql`,
    );
    await client.query(
      `CREATE TRIGGER fail_revision_settle_966301
       BEFORE UPDATE ON revisions_revision
       FOR EACH ROW EXECUTE FUNCTION fail_revision_settle_966301()`,
    );
    const failed = await sendUpdate(evidence, 9663012, "retry-966301-a");
    expect(failed.status).toBe(503);
    expect(failed.body).toMatchObject({ reason: "temporary_failure" });
    const afterRollback = await client.query(
      `SELECT rev.status, rev.fee_settled_at,
              att.status AS attempt_status,
              (SELECT count(*)::int FROM payments_paymentreceipt
               WHERE customer_id = $2) AS receipts,
              (SELECT count(*)::int FROM payments_paymentevent
               WHERE customer_id = $2) AS events
       FROM revisions_revision rev
       JOIN payments_paymentattempt att ON att.revision_id = rev.id
       WHERE rev.id = $1`,
      [revisionId, customerId],
    );
    expect(afterRollback.rows).toEqual([
      {
        status: "awaiting_fee",
        fee_settled_at: null,
        attempt_status: "active",
        receipts: 0,
        events: 0,
      },
    ]);
    await client.query(
      "DROP TRIGGER fail_revision_settle_966301 ON revisions_revision",
    );
    await client.query("DROP FUNCTION fail_revision_settle_966301()");

    const settled = await sendUpdate(evidence, 9663012, "retry-966301-a");
    expect(settled.status).toBe(200);
    expect(settled.body).toMatchObject({
      view: "revision_fee",
      message: expect.stringMatching(persian),
      revision: {
        reference,
        order_reference: orderReference,
        fee: 100,
        status: "awaiting_confirmation",
        fee_settled_at: expect.any(String),
      },
    });
    expect(String(settled.body.message)).toMatch(/پرداخت/);

    const afterSettlement = await client.query(
      `SELECT rev.status, rev.fee_settled_at, rev.fee_settled_at IS NOT NULL AS fee_settled,
              att.status AS attempt_status,
              rec.purpose AS receipt_purpose,
              rec.obligation_id,
              rec.currency AS receipt_currency,
              rec.amount AS receipt_amount,
              rec.credit_applied AS receipt_credit,
              rec.invoice_payload AS receipt_payload,
              rec.telegram_payment_charge_id,
              rec.provider_payment_charge_id,
              rec.evidence,
              ord.state AS order_state,
              ord.revision_confirmed_at, ord.revision_due_at
       FROM revisions_revision rev
       JOIN orders_order ord ON ord.id = rev.order_id
       JOIN payments_paymentattempt att ON att.revision_id = rev.id
       JOIN payments_paymentreceipt rec ON rec.attempt_id = att.id
       WHERE rev.id = $1`,
      [revisionId],
    );
    expect(afterSettlement.rows).toHaveLength(1);
    const row = afterSettlement.rows[0];
    expect(row).toMatchObject({
      status: "awaiting_confirmation",
      fee_settled: true,
      attempt_status: "settled",
      receipt_purpose: "revision_fee",
      obligation_id: null,
      receipt_currency: "XTR",
      receipt_amount: 100,
      receipt_credit: 0,
      receipt_payload: payload,
      telegram_payment_charge_id: "charge-966301",
      provider_payment_charge_id: "provider-966301",
      evidence: {
        kind: "successful_payment",
        currency: "XTR",
        total_amount: 100,
        invoice_payload: payload,
        telegram_payment_charge_id: "charge-966301",
        provider_payment_charge_id: "provider-966301",
      },
      order_state: "delivered",
      revision_confirmed_at: null,
      revision_due_at: null,
    });
    expect(row.fee_settled_at).toBeInstanceOf(Date);
  } finally {
    await client.query(
      "DROP TRIGGER IF EXISTS fail_revision_settle_966301 ON revisions_revision",
    );
    await client.query("DROP FUNCTION IF EXISTS fail_revision_settle_966301()");
    await client.end();
  }
}, 30_000);
