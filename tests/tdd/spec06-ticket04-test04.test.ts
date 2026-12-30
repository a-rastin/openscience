import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Top-up creates no Order settlement or Referral Reward and conflicting receipts enter reconciliation without extra credit", async () => {
  const state = readHarnessState();
  const senderId = "964401";
  const inviterId = "964402";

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
    await control("PUT", {
      memberships: {
        [senderId]: { status: "member" },
        [inviterId]: { status: "member" },
      },
    });
    await sendUpdate(senderId, { kind: "message", text: "/start" });
    await sendUpdate(inviterId, { kind: "message", text: "/start" });
    const customer = await client.query(
      "SELECT id::int AS id FROM access_customer WHERE telegram_id = $1",
      [senderId],
    );
    const customerId = customer.rows[0].id as number;
    const inviter = await client.query(
      "SELECT id::int AS id FROM access_customer WHERE telegram_id = $1",
      [inviterId],
    );
    const inviterCustomerId = inviter.rows[0].id as number;

    const reference = "opaque-order-964401";
    const order = await client.query(
      `INSERT INTO orders_order
         (customer_id, reference, title, researcher_name, offering, state, intake_completed)
       VALUES ($1, $2, 'پروپوزال', 'پژوهشگر', 'thesis_proposal', 'awaiting_deposit', TRUE)
       RETURNING id::int AS id`,
      [customerId, reference],
    );
    const orderId = order.rows[0].id as number;
    const quote = await client.query(
      `INSERT INTO quotes_quote (order_id, option, total, duration)
       VALUES ($1, 'rush', 850, 3) RETURNING id::int AS id`,
      [orderId],
    );
    const quoteId = quote.rows[0].id as number;
    await client.query(
      `INSERT INTO payments_paymentobligation (quote_id, kind, amount, status)
       VALUES ($1, 'deposit', 425, 'unpaid'),
              ($1, 'final_payment', 425, 'unpaid')`,
      [quoteId],
    );
    await client.query(
      `INSERT INTO referrals_invitationlink (customer_id, token, created_at)
       VALUES ($1, $2, NOW())`,
      [inviterCustomerId, `invite-${inviterId}`],
    );
    await client.query(
      `INSERT INTO referrals_invitation (inviter_id, invited_id, created_at)
       VALUES ($1, $2, NOW())`,
      [inviterCustomerId, customerId],
    );

    const started = await sendUpdate(senderId, {
      kind: "callback",
      text: "pay:top_up:100",
    });
    expect(started.status).toBe(200);
    const attemptReference = started.body.attempt.reference as string;
    const payload = started.body.invoice.payload as string;
    const approved = await sendUpdate(
      senderId,
      {
        kind: "pre_checkout_query",
        id: "pre-964401",
        currency: "XTR",
        total_amount: 100,
        invoice_payload: payload,
      },
      9644011,
    );
    expect(approved.body).toEqual({ ok: true });
    const settled = await sendUpdate(
      senderId,
      {
        kind: "successful_payment",
        currency: "XTR",
        total_amount: 100,
        invoice_payload: payload,
        telegram_payment_charge_id: "charge-964401",
        provider_payment_charge_id: "provider-964401",
      },
      9644012,
      "retry-964401",
    );
    expect(settled.status).toBe(200);
    expect(settled.body).toMatchObject({
      view: "wallet",
      balance: { available: 100, allocated: 0 },
    });

    const effects = await client.query(
      `SELECT ord.state AS order_state,
              (SELECT count(*)::int FROM payments_paymentobligation
               WHERE quote_id = $2 AND status = 'unpaid') AS unpaid_obligations,
              (SELECT count(*)::int FROM referrals_reward
               WHERE inviter_id = $3) AS reward_count,
              (SELECT count(*)::int FROM wallet_walletallocation
               WHERE attempt_reference = $4) AS allocation_count,
              (SELECT count(*)::int FROM wallet_walletreservation
               WHERE attempt_reference = $5) AS reservation_count,
              c.first_deposit_settled_at
       FROM orders_order ord
       JOIN access_customer c ON c.id = ord.customer_id
       WHERE ord.id = $1`,
      [
        orderId,
        quoteId,
        inviterCustomerId,
        attemptReference,
        attemptReference,
      ],
    );
    expect(effects.rows).toEqual([
      {
        order_state: "awaiting_deposit",
        unpaid_obligations: 2,
        reward_count: 0,
        allocation_count: 0,
        reservation_count: 0,
        first_deposit_settled_at: null,
      },
    ]);

    const conflictEvidence = {
      kind: "successful_payment",
      currency: "XTR",
      total_amount: 150,
      invoice_payload: payload,
      telegram_payment_charge_id: "charge-964401",
      provider_payment_charge_id: "provider-964401",
    };
    const sameChargeConflict = await sendUpdate(
      senderId,
      conflictEvidence,
      9644013,
      "conflict-964401-a",
    );
    expect(sameChargeConflict.status).toBe(200);
    const distinctChargeConflict = await sendUpdate(
      senderId,
      {
        kind: "successful_payment",
        currency: "XTR",
        total_amount: 100,
        invoice_payload: payload,
        telegram_payment_charge_id: "charge-964401-extra",
        provider_payment_charge_id: "provider-964401-extra",
      },
      9644014,
      "conflict-964401-b",
    );
    expect(distinctChargeConflict.status).toBe(200);

    const cases = await client.query(
      `SELECT kind, reason, status, purpose, amount::int AS amount,
              currency, invoice_payload, telegram_payment_charge_id
       FROM payments_paymentreconciliationcase
       WHERE customer_id = $1 ORDER BY id`,
      [customerId],
    );
    expect(cases.rows).toEqual([
      {
        kind: "conflicting_payment",
        reason: "charge_conflict",
        status: "pending",
        purpose: "top_up",
        amount: 150,
        currency: "XTR",
        invoice_payload: payload,
        telegram_payment_charge_id: "charge-964401",
      },
      {
        kind: "conflicting_payment",
        reason: "attempt_already_settled",
        status: "pending",
        purpose: "top_up",
        amount: 100,
        currency: "XTR",
        invoice_payload: payload,
        telegram_payment_charge_id: "charge-964401-extra",
      },
    ]);

    const conflictReplay = await sendUpdate(
      senderId,
      conflictEvidence,
      9644015,
      "conflict-964401-a-replay",
    );
    expect(conflictReplay.status).toBe(200);
    const afterConflicts = await client.query(
      `SELECT (SELECT count(*)::int FROM payments_paymentreceipt
               WHERE customer_id = $1) AS receipt_count,
              (SELECT count(*)::int FROM wallet_walletgrant
               WHERE customer_id = $2) AS grant_count,
              (SELECT count(*)::int FROM payments_paymentreconciliationcase
               WHERE customer_id = $3) AS case_count,
              (SELECT count(*)::int FROM referrals_reward
               WHERE inviter_id = $4) AS reward_count,
              (SELECT sum(amount)::int FROM wallet_walletledgerentry
               WHERE customer_id = $5) AS balance_total`,
      [
        customerId,
        customerId,
        customerId,
        inviterCustomerId,
        customerId,
      ],
    );
    expect(afterConflicts.rows).toEqual([
      {
        receipt_count: 1,
        grant_count: 1,
        case_count: 2,
        reward_count: 0,
        balance_total: 100,
      },
    ]);
    const wallet = await sendUpdate(senderId, {
      kind: "message",
      text: "/wallet",
    });
    expect(wallet.body.balance).toEqual({ available: 100, allocated: 0 });
  } finally {
    await client.end();
  }
}, 30_000);
