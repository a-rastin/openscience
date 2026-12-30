import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Conflicting payment evidence preserves the accepted receipt and settled obligation while separate conflicts add no second effect", async () => {
  const state = readHarnessState();
  const senderId = "963301";
  const reference = "opaque-order-963301";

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

  try {
    await control("PUT", { memberships: { [senderId]: { status: "member" } } });
    await sendUpdate(senderId, { kind: "message", text: "/start" });
    const customer = await client.query(
      "SELECT id::int AS id FROM access_customer WHERE telegram_id = $1",
      [senderId],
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
       VALUES ($1, 'rush', 850, 3)
       RETURNING id::int AS id`,
      [order.rows[0].id],
    );
    const obligations = await client.query(
      `INSERT INTO payments_paymentobligation (quote_id, kind, amount, status)
       VALUES ($1, 'deposit', 425, 'unpaid'),
              ($1, 'final_payment', 425, 'unpaid')
       RETURNING id::int AS id, kind`,
      [quote.rows[0].id],
    );
    const depositObligationId = obligations.rows.find(
      (row) => row.kind === "deposit",
    ).id as number;
    const grant = await client.query(
      `INSERT INTO wallet_walletgrant
         (customer_id, source_reference, amount, offering_scope, created_at)
       VALUES ($1, $2, 100, '[]'::jsonb, $3)
       RETURNING id::int AS id`,
      [customerId, `discount:CONFLICT100-${senderId}`, "2026-12-01T09:00:00Z"],
    );
    await client.query(
      `INSERT INTO wallet_walletledgerentry
         (customer_id, grant_id, amount, created_at)
       VALUES ($1, $2, 100, $3)`,
      [customerId, grant.rows[0].id, "2026-12-01T09:00:00Z"],
    );

    const started = await sendUpdate(senderId, {
      kind: "callback",
      text: `pay:deposit:${reference}`,
    });
    expect(started.status).toBe(200);
    const attemptReference = started.body.attempt.reference as string;
    const payload = started.body.invoice.payload as string;
    const approved = await sendUpdate(
      senderId,
      {
        kind: "pre_checkout_query",
        id: "pre-963301",
        currency: "XTR",
        total_amount: 325,
        invoice_payload: payload,
      },
      9633011,
    );
    expect(approved.body).toEqual({ ok: true });

    const accepted = {
      kind: "successful_payment",
      currency: "XTR",
      total_amount: 325,
      invoice_payload: payload,
      telegram_payment_charge_id: "charge-963301-accepted",
      provider_payment_charge_id: "provider-963301-accepted",
    };
    const settled = await sendUpdate(senderId, accepted, 9633012);
    expect(settled.status).toBe(200);
    expect(settled.body).toMatchObject({ view: "order_detail" });

    const receiptBefore = (
      await client.query(
        `SELECT id::int AS id, customer_id::int AS customer_id,
                attempt_id::int AS attempt_id, obligation_id::int AS obligation_id,
                amount, credit_applied, currency, invoice_payload,
                telegram_payment_charge_id, provider_payment_charge_id, evidence
         FROM payments_paymentreceipt
         WHERE customer_id = $1`,
        [customerId],
      )
    ).rows;
    expect(receiptBefore).toHaveLength(1);
    const acceptedReceiptId = receiptBefore[0].id as number;
    const acceptedEvidence = receiptBefore[0].evidence;

    const conflictEvidence = {
      ...accepted,
      total_amount: 999,
      invoice_payload: "conflicting-payload-963301",
      provider_payment_charge_id: "provider-963301-conflict",
    };
    const conflict = await sendUpdate(
      senderId,
      conflictEvidence,
      9633013,
      "retry-conflict-963301",
    );
    expect(conflict.status).toBe(200);
    const conflictReplay = await sendUpdate(
      senderId,
      conflictEvidence,
      9633014,
      "retry-conflict-963301-b",
    );
    expect(conflictReplay.status).toBe(200);

    let cases = await client.query(
      `SELECT id::int AS id, kind, reason, status,
              customer_id::int AS customer_id,
              attempt_id::int AS attempt_id,
              obligation_id::int AS obligation_id,
              receipt_id::int AS receipt_id,
              purpose, amount::int AS amount, currency,
              invoice_payload, telegram_payment_charge_id, evidence
       FROM payments_paymentreconciliationcase
       WHERE customer_id = $1
       ORDER BY id`,
      [customerId],
    );
    expect(cases.rows).toHaveLength(1);
    const conflictCase = cases.rows[0];
    expect(conflictCase).toMatchObject({
      kind: "conflicting_payment",
      reason: "charge_conflict",
      status: "pending",
      customer_id: customerId,
      obligation_id: depositObligationId,
      receipt_id: acceptedReceiptId,
      purpose: "deposit",
      currency: "XTR",
      invoice_payload: "conflicting-payload-963301",
      telegram_payment_charge_id: "charge-963301-accepted",
    });
    expect(conflictCase.attempt_id).toEqual(expect.any(Number));
    expect(conflictCase.amount).toBe(999);
    expect(conflictCase.evidence).toMatchObject(conflictEvidence);

    const secondCharge = {
      ...accepted,
      telegram_payment_charge_id: "charge-963301-second",
      provider_payment_charge_id: "provider-963301-second",
    };
    const distinct = await sendUpdate(senderId, secondCharge, 9633015);
    expect(distinct.status).toBe(200);

    cases = await client.query(
      `SELECT id::int AS id, kind, reason, status,
              obligation_id::int AS obligation_id,
              receipt_id::int AS receipt_id,
              telegram_payment_charge_id, evidence
       FROM payments_paymentreconciliationcase
       WHERE customer_id = $1
       ORDER BY id`,
      [customerId],
    );
    expect(cases.rows).toHaveLength(2);
    expect(cases.rows[0]).toMatchObject({
      kind: "conflicting_payment",
      reason: "charge_conflict",
      status: "pending",
      receipt_id: acceptedReceiptId,
      telegram_payment_charge_id: "charge-963301-accepted",
    });
    expect(cases.rows[1]).toMatchObject({
      kind: "conflicting_payment",
      reason: "obligation_already_settled",
      status: "pending",
      receipt_id: acceptedReceiptId,
      obligation_id: depositObligationId,
      telegram_payment_charge_id: "charge-963301-second",
    });
    expect(cases.rows[1].id).not.toBe(cases.rows[0].id);
    expect(cases.rows[1].evidence).toMatchObject(secondCharge);

    const acceptedReplay = await sendUpdate(
      senderId,
      accepted,
      9633016,
      "retry-accepted-963301",
    );
    expect(acceptedReplay.status).toBe(200);
    expect(acceptedReplay.body).toMatchObject({ view: "order_detail" });

    const casesAfterReplay = await client.query(
      `SELECT count(*)::int AS count FROM payments_paymentreconciliationcase
       WHERE customer_id = $1`,
      [customerId],
    );
    expect(casesAfterReplay.rows).toEqual([{ count: 2 }]);

    const receiptsAfter = await client.query(
      `SELECT id::int AS id, customer_id::int AS customer_id,
              attempt_id::int AS attempt_id,
              obligation_id::int AS obligation_id, amount, credit_applied,
              currency, invoice_payload, telegram_payment_charge_id,
              provider_payment_charge_id, evidence
       FROM payments_paymentreceipt
       WHERE customer_id = $1`,
      [customerId],
    );
    expect(receiptsAfter.rows).toEqual(receiptBefore);

    const stateRows = await client.query(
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
      [attemptReference],
    );
    expect(stateRows.rows).toEqual([
      {
        order_state: "awaiting_review",
        attempt_status: "settled",
        obligation_status: "paid",
        allocation_status: "spent",
      },
    ]);
    const obligationsAfter = await client.query(
      `SELECT kind, status FROM payments_paymentobligation
       WHERE quote_id = $1 ORDER BY kind`,
      [quote.rows[0].id],
    );
    expect(obligationsAfter.rows).toEqual([
      { kind: "deposit", status: "paid" },
      { kind: "final_payment", status: "unpaid" },
    ]);
    const ledger = await client.query(
      `SELECT amount FROM wallet_walletledgerentry
       WHERE customer_id = $1 ORDER BY id`,
      [customerId],
    );
    expect(ledger.rows.map((row) => row.amount)).toEqual([100, -100]);
    expect(acceptedEvidence).toMatchObject(accepted);
  } finally {
    await client.end();
  }
}, 30_000);
