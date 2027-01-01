import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("A paid Revision keeps its fee, payment reference and settlement through amendments", async () => {
  const state = readHarnessState();
  const sender = "103002";
  const orderReference = "revision-paid-amend-103002";
  const firstSendAt = "2026-08-01T08:30:00Z";
  const submittedAt = "2026-10-01T12:00:00Z";
  const amendedAt = "2026-10-01T12:05:00Z";
  const afterPaymentAt = "2026-10-01T12:10:00Z";

  const control = async (path: string, body: unknown) => {
    const response = await fetch(`${state.telegramApiBaseUrl}${path}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    expect(response.ok).toBe(true);
  };
  await control("/__control", {
    memberships: { [sender]: { status: "member" } },
  });
  await control("/__control/clock", { now: submittedAt });

  let updateId = 103002001;
  const sendUpdate = async (
    body: Record<string, unknown>,
    retryKey?: string,
  ) => {
    const current = updateId++;
    const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${state.botApiToken}`,
        "Content-Type": "application/json",
        "X-Telegram-Sender-Id": sender,
        "X-Telegram-Update-Id": String(current),
        ...(retryKey === undefined ? {} : { "Idempotency-Key": retryKey }),
      },
      body: JSON.stringify({
        update_id: current,
        display_name: `مشتری ${sender}`,
        chat_type: "private",
        ...body,
      }),
    });
    return { status: response.status, body: await response.json() };
  };

  const client = new pg.Client({
    ...state.database,
    database: state.database.name,
  });
  await client.connect();
  try {
    expect(
      (await sendUpdate({ kind: "message", text: "/start" }, "s10-03-t2-start"))
        .status,
    ).toBe(200);
    const customerId = (
      await client.query(
        "SELECT id::int AS id FROM access_customer WHERE telegram_id = $1",
        [sender],
      )
    ).rows[0].id as number;
    const orderId = (
      await client.query(
        `INSERT INTO orders_order
           (customer_id, reference, title, researcher_name, offering, state,
            intake_completed, version)
         VALUES ($1, $2, 'پایان‌نامه', 'پژوهشگر', 'paper', 'delivered', TRUE, 2)
         RETURNING id::int AS id`,
        [customerId, orderReference],
      )
    ).rows[0].id as number;
    const quoteId = (
      await client.query(
        `INSERT INTO quotes_quote (order_id, option, total, duration)
         VALUES ($1, 'standard', 400, 4) RETURNING id::int AS id`,
        [orderId],
      )
    ).rows[0].id as number;
    await client.query(
      `INSERT INTO payments_paymentobligation (quote_id, kind, amount, status)
       VALUES ($1, 'deposit', 200, 'paid'), ($1, 'final_payment', 200, 'paid')`,
      [quoteId],
    );
    const archiveId = (
      await client.query(
        `INSERT INTO orders_filereference
           (order_id, reference, purpose, available, version)
         VALUES ($1, $2, 'archive', TRUE, 2) RETURNING id::int AS id`,
        [orderId, `archive-${orderReference}`],
      )
    ).rows[0].id as number;
    await client.query(
      `INSERT INTO orders_deliverysend
         (order_id, file_reference_id, version, recipient_telegram_id,
          message_id, sent_at)
       VALUES ($1, $2, 2, $3, 702, $4)`,
      [orderId, archiveId, Number(sender), firstSendAt],
    );

    const submitted = await sendUpdate(
      {
        kind: "callback",
        text: `revision:submit:${orderReference}`,
        revision_text: "درخواست پرداختی",
      },
      "s10-03-t2-submit",
    );
    expect(submitted.status).toBe(200);
    expect(submitted.body).toMatchObject({
      eligibility: "paid",
      fee: 350,
      status: "awaiting_fee",
    });
    const reference = submitted.body.reference as string;

    const checkout = await sendUpdate(
      { kind: "callback", text: `pay:revision_fee:${reference}` },
      "s10-03-t2-checkout",
    );
    expect(checkout.status).toBe(200);
    const attemptReference = checkout.body.attempt.reference as string;
    const payload = checkout.body.invoice.payload as string;

    await control("/__control/clock", { now: amendedAt });
    const prompt = await sendUpdate(
      { kind: "callback", text: `revision:amend:${orderReference}:1` },
      "s10-03-t2-prompt",
    );
    expect(prompt.status).toBe(200);
    expect(prompt.body.view).toBe("revision_prompt");
    const amended = await sendUpdate(
      { kind: "message", text: "ویرایش پیش از پرداخت" },
      "s10-03-t2-amend-before",
    );
    expect(amended.status, JSON.stringify(amended.body)).toBe(200);
    expect(amended.body).toMatchObject({
      reference,
      version: 2,
      eligibility: "paid",
      fee: 350,
      status: "awaiting_fee",
      submitted_at: submittedAt,
      amended_at: amendedAt,
    });
    const attempts = await client.query(
      `SELECT reference, status, amount_due FROM payments_paymentattempt
       WHERE reference = $1`,
      [attemptReference],
    );
    expect(attempts.rows).toEqual([
      { reference: attemptReference, status: "active", amount_due: 350 },
    ]);

    const resumed = await sendUpdate(
      { kind: "callback", text: `pay:revision_fee:${reference}` },
      "s10-03-t2-resume",
    );
    expect(resumed.body.attempt.reference).toBe(attemptReference);

    const approved = await sendUpdate(
      {
        kind: "pre_checkout_query",
        id: "pre-revision-amend-103002",
        currency: "XTR",
        total_amount: 350,
        invoice_payload: payload,
      },
      "s10-03-t2-approve",
    );
    expect(approved.status).toBe(200);
    const settled = await sendUpdate(
      {
        kind: "successful_payment",
        currency: "XTR",
        total_amount: 350,
        invoice_payload: payload,
        telegram_payment_charge_id: "charge-revision-amend-103002",
        provider_payment_charge_id: "provider-revision-amend-103002",
      },
      "s10-03-t2-settle",
    );
    expect(settled.status).toBe(200);

    await control("/__control/clock", { now: afterPaymentAt });
    const afterPayment = await sendUpdate(
      {
        kind: "callback",
        text: `revision:amend:${orderReference}:2`,
        revision_text: "ویرایش پس از پرداخت",
      },
      "s10-03-t2-amend-after",
    );
    expect(afterPayment.status, JSON.stringify(afterPayment.body)).toBe(200);
    expect(afterPayment.body).toMatchObject({
      reference,
      version: 3,
      eligibility: "paid",
      fee: 350,
      status: "awaiting_confirmation",
      next_action: "await_confirmation",
      submitted_at: submittedAt,
      amended_at: afterPaymentAt,
    });

    const stateRows = await client.query(
      `SELECT r.version, r.submitted_at, r.eligibility, r.fee, r.status,
              r.fee_settled_at, r.request_text,
              (SELECT count(*)::int FROM payments_paymentattempt a
               WHERE a.revision_id = r.id) AS attempts,
              (SELECT count(*)::int FROM payments_paymentreceipt p
               JOIN payments_paymentattempt a ON p.attempt_id = a.id
               WHERE a.revision_id = r.id) AS receipts
       FROM revisions_revision r WHERE r.reference = $1`,
      [reference],
    );
    expect(stateRows.rows).toEqual([
      {
        version: 3,
        submitted_at: new Date(submittedAt),
        eligibility: "paid",
        fee: 350,
        status: "awaiting_confirmation",
        fee_settled_at: new Date(amendedAt),
        request_text: "ویرایش پس از پرداخت",
        attempts: 1,
        receipts: 1,
      },
    ]);
    const attempt = await client.query(
      "SELECT status FROM payments_paymentattempt WHERE reference = $1",
      [attemptReference],
    );
    expect(attempt.rows).toEqual([{ status: "settled" }]);
  } finally {
    await client.end();
  }
}, 60_000);
