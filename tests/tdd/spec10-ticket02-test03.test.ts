import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Revision fee stays due through pre-checkout approval and settles after membership lapses without starting a deadline", async () => {
  const state = readHarnessState();
  const sender = "101204";
  const orderReference = "revision-fee-settlement-101204";
  const persian = /[\u0600-\u06FF]/;
  const firstSendAt = "2026-08-01T08:30:00Z";
  const submittedAt = "2026-10-01T12:00:00Z";
  let updateId = 101204001;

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
    const currentUpdateId = updateId++;
    const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${state.botApiToken}`,
        "Content-Type": "application/json",
        "X-Telegram-Sender-Id": target,
        "X-Telegram-Update-Id": String(currentUpdateId),
        ...(retryKey === undefined ? {} : { "Idempotency-Key": retryKey }),
      },
      body: JSON.stringify({
        update_id: currentUpdateId,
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
    await control("PUT", { memberships: { [sender]: { status: "member" } } });
    await control("PUT", { now: submittedAt });
    expect(
      (await sendUpdate(sender, { kind: "message", text: "/start" })).status,
    ).toBe(200);
    const customer = await client.query(
      "SELECT id::int AS id FROM access_customer WHERE telegram_id = $1",
      [sender],
    );
    const customerId = customer.rows[0].id as number;
    const order = await client.query(
      `INSERT INTO orders_order
         (customer_id, reference, title, researcher_name, offering, state,
          intake_completed, version)
       VALUES ($1, $2, 'پایان‌نامه', 'پژوهشگر', 'paper', 'delivered', TRUE, 2)
       RETURNING id::int AS id`,
      [customerId, orderReference],
    );
    const orderId = order.rows[0].id as number;
    const quote = await client.query(
      `INSERT INTO quotes_quote (order_id, option, total, duration)
       VALUES ($1, 'standard', 400, 4)
       RETURNING id::int AS id`,
      [orderId],
    );
    await client.query(
      `INSERT INTO payments_paymentobligation (quote_id, kind, amount, status)
       VALUES ($1, 'deposit', 200, 'paid'),
              ($1, 'final_payment', 200, 'paid')`,
      [quote.rows[0].id],
    );
    const archive = await client.query(
      `INSERT INTO orders_filereference
         (order_id, reference, purpose, available, version)
       VALUES ($1, $2, 'archive', TRUE, 2)
       RETURNING id::int AS id`,
      [orderId, "revision-fee-settlement-archive-101204"],
    );
    await client.query(
      `INSERT INTO orders_deliverysend
         (order_id, file_reference_id, version, recipient_telegram_id,
          message_id, sent_at)
       VALUES ($1, $2, 2, $3, 603, $4)`,
      [orderId, archive.rows[0].id, Number(sender), firstSendAt],
    );

    const submitted = await sendUpdate(
      sender,
      {
        kind: "callback",
        text: `revision:submit:${orderReference}`,
        revision_text: "اصلاحیه پرداختی",
      },
      "spec10-02-settlement-submit",
    );
    expect(submitted.status).toBe(200);
    const revisionReference = submitted.body.reference as string;
    const started = await sendUpdate(sender, {
      kind: "callback",
      text: `pay:revision_fee:${revisionReference}`,
    });
    expect(started.status).toBe(200);
    const attemptReference = started.body.attempt.reference as string;
    const payload = started.body.invoice.payload as string;

    const wrongAmount = await sendUpdate(sender, {
      kind: "pre_checkout_query",
      id: "pre-revision-wrong-101204",
      currency: "XTR",
      total_amount: 349,
      invoice_payload: payload,
    });
    expect(wrongAmount.status).toBe(200);
    expect(wrongAmount.body).toEqual({
      ok: false,
      reason: "amount_mismatch",
    });
    const afterWrong = await client.query(
      `SELECT rev.status AS revision_status, rev.fee_settled_at,
              att.status AS attempt_status,
              att.approved_at IS NOT NULL AS approved,
              (SELECT count(*)::int FROM payments_paymentreceipt
               WHERE attempt_id = att.id) AS receipts
       FROM revisions_revision rev
       JOIN payments_paymentattempt att ON att.revision_id = rev.id
       WHERE att.reference = $1`,
      [attemptReference],
    );
    expect(afterWrong.rows).toEqual([
      {
        revision_status: "awaiting_fee",
        fee_settled_at: null,
        attempt_status: "active",
        approved: false,
        receipts: 0,
      },
    ]);

    const approved = await sendUpdate(sender, {
      kind: "pre_checkout_query",
      id: "pre-revision-101204",
      currency: "XTR",
      total_amount: 350,
      invoice_payload: payload,
    });
    expect(approved.status).toBe(200);
    expect(approved.body).toEqual({ ok: true });
    const afterApproval = await client.query(
      `SELECT rev.status AS revision_status, rev.fee_settled_at,
              att.status AS attempt_status,
              att.approved_at IS NOT NULL AS approved,
              (SELECT count(*)::int FROM payments_paymentreceipt
               WHERE attempt_id = att.id) AS receipts,
              ord.revision_confirmed_at, ord.revision_due_at
       FROM revisions_revision rev
       JOIN payments_paymentattempt att ON att.revision_id = rev.id
       JOIN orders_order ord ON ord.id = rev.order_id
       WHERE att.reference = $1`,
      [attemptReference],
    );
    expect(afterApproval.rows).toEqual([
      {
        revision_status: "awaiting_fee",
        fee_settled_at: null,
        attempt_status: "active",
        approved: true,
        receipts: 0,
        revision_confirmed_at: null,
        revision_due_at: null,
      },
    ]);

    await control("PUT", { memberships: { [sender]: { status: "left" } } });
    const settled = await sendUpdate(
      sender,
      {
        kind: "successful_payment",
        currency: "XTR",
        total_amount: 350,
        invoice_payload: payload,
        telegram_payment_charge_id: "charge-revision-101204",
        provider_payment_charge_id: "provider-revision-101204",
      },
      "spec10-02-settlement-success",
    );
    expect(settled.status).toBe(200);
    expect(settled.body).toMatchObject({
      view: "revision_fee",
      message: expect.stringMatching(persian),
      revision: {
        reference: revisionReference,
        order_reference: orderReference,
        fee: 350,
        status: "awaiting_confirmation",
        fee_settled_at: submittedAt,
      },
    });
    const afterSettlement = await client.query(
      `SELECT rev.status AS revision_status, rev.fee_settled_at,
              att.status AS attempt_status,
              rec.purpose AS receipt_purpose,
              rec.amount AS receipt_amount,
              rec.credit_applied AS receipt_credit,
              rec.obligation_id,
              rec.telegram_payment_charge_id,
              ord.state AS order_state,
              ord.revision_confirmed_at, ord.revision_due_at
       FROM revisions_revision rev
       JOIN payments_paymentattempt att ON att.revision_id = rev.id
       JOIN payments_paymentreceipt rec ON rec.attempt_id = att.id
       JOIN orders_order ord ON ord.id = rev.order_id
       WHERE att.reference = $1`,
      [attemptReference],
    );
    expect(afterSettlement.rows).toEqual([
      {
        revision_status: "awaiting_confirmation",
        fee_settled_at: new Date(submittedAt),
        attempt_status: "settled",
        receipt_purpose: "revision_fee",
        receipt_amount: 350,
        receipt_credit: 0,
        obligation_id: null,
        telegram_payment_charge_id: "charge-revision-101204",
        order_state: "delivered",
        revision_confirmed_at: null,
        revision_due_at: null,
      },
    ]);

    const blockedHistory = await sendUpdate(sender, {
      kind: "callback",
      text: "view:order_history",
    });
    expect(blockedHistory.status).toBe(403);
    expect(blockedHistory.body).toMatchObject({
      reason: "channel_membership_required",
    });

    await control("PUT", { memberships: { [sender]: { status: "member" } } });
    const history = await sendUpdate(sender, {
      kind: "callback",
      text: "view:order_history",
    });
    expect(history.status).toBe(200);
    expect(String(history.body.message)).toContain("در انتظار تأیید مدیر");
    expect(String(history.body.message)).toContain(revisionReference);
    expect(
      (history.body.buttons ?? []).some((button: { action: string }) =>
        button.action.startsWith("pay:revision_fee:"),
      ),
    ).toBe(false);
    const detail = await sendUpdate(sender, {
      kind: "callback",
      text: `order:${orderReference}`,
    });
    expect(detail.status).toBe(200);
    expect(String(detail.body.message)).toContain("در انتظار تأیید مدیر");
    expect(
      (detail.body.buttons ?? []).some((button: { action: string }) =>
        button.action.startsWith("pay:revision_fee:"),
      ),
    ).toBe(false);
  } finally {
    await client.end();
  }
}, 60_000);
