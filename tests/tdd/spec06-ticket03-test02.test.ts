import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Unmatched successful payment evidence records pending reconciliation cases independently of membership without financial effects", async () => {
  const state = readHarnessState();
  const senderId = "963201";
  const otherId = "963202";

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
        [otherId]: { status: "member" },
      },
    });
    await sendUpdate(senderId, { kind: "message", text: "/start" });
    await sendUpdate(otherId, { kind: "message", text: "/start" });

    const customer = await client.query(
      "SELECT id::int AS id FROM access_customer WHERE telegram_id = $1",
      [senderId],
    );
    const customerId = customer.rows[0].id as number;
    const other = await client.query(
      "SELECT id::int AS id FROM access_customer WHERE telegram_id = $1",
      [otherId],
    );
    const otherCustomerId = other.rows[0].id as number;
    const reference = "opaque-order-963201";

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
      [customerId, `discount:UNMATCHED100-${senderId}`, "2026-12-01T09:00:00Z"],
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
        id: "pre-963201",
        currency: "XTR",
        total_amount: 325,
        invoice_payload: payload,
      },
      9632011,
    );
    expect(approved.body).toEqual({ ok: true });

    await control("PUT", { memberships: { [senderId]: { status: "left" } } });
    const success = (
      sender: string,
      values: Record<string, unknown>,
      updateId: number,
      retryKey?: string,
    ) =>
      sendUpdate(
        sender,
        { kind: "successful_payment", ...values },
        updateId,
        retryKey,
      );

    const unmatched = [
      {
        response: await success(
          senderId,
          {
            currency: "XTR",
            total_amount: 325,
            invoice_payload: "wrong-payload-963201",
            telegram_payment_charge_id: "charge-963201-payload",
          },
          9632012,
        ),
        reason: "payload_mismatch",
        telegramId: senderId,
        chargeId: "charge-963201-payload",
        linkedAttempt: false,
      },
      {
        response: await success(
          otherId,
          {
            currency: "XTR",
            total_amount: 325,
            invoice_payload: payload,
            telegram_payment_charge_id: "charge-963201-payer",
          },
          9632013,
        ),
        reason: "payer_mismatch",
        telegramId: otherId,
        chargeId: "charge-963201-payer",
        linkedAttempt: true,
      },
      {
        response: await success(
          senderId,
          {
            currency: "XTR",
            total_amount: 324,
            invoice_payload: payload,
            telegram_payment_charge_id: "charge-963201-amount",
          },
          9632014,
        ),
        reason: "amount_mismatch",
        telegramId: senderId,
        chargeId: "charge-963201-amount",
        linkedAttempt: true,
      },
      {
        response: await success(
          senderId,
          {
            currency: "USD",
            total_amount: 325,
            invoice_payload: payload,
            telegram_payment_charge_id: "charge-963201-currency",
          },
          9632015,
        ),
        reason: "currency_mismatch",
        telegramId: senderId,
        chargeId: "charge-963201-currency",
        linkedAttempt: true,
      },
      {
        response: await success(
          senderId,
          {
            currency: "XTR",
            total_amount: 325,
            invoice_payload: payload,
          },
          9632016,
        ),
        reason: "missing_charge_id",
        telegramId: senderId,
        chargeId: "",
        linkedAttempt: true,
      },
    ];
    for (const item of unmatched) {
      expect(item.response.status).toBe(200);
    }

    const replay = await success(
      senderId,
      {
        currency: "XTR",
        total_amount: 324,
        invoice_payload: payload,
        telegram_payment_charge_id: "charge-963201-amount",
      },
      9632017,
      "retry-replay-963201",
    );
    expect(replay.status).toBe(200);

    const cases = await client.query(
      `SELECT c.telegram_id::text AS telegram_id,
              rc.kind, rc.reason, rc.status,
              rc.telegram_payment_charge_id, rc.attempt_id IS NOT NULL AS linked_attempt
       FROM payments_paymentreconciliationcase rc
       JOIN access_customer c ON c.id = rc.customer_id
       WHERE rc.customer_id IN ($1, $2)
       ORDER BY rc.id`,
      [customerId, otherCustomerId],
    );
    expect(cases.rows).toHaveLength(5);
    expect(
      cases.rows.map((row) => ({
        telegram_id: row.telegram_id,
        kind: row.kind,
        reason: row.reason,
        status: row.status,
        charge: row.telegram_payment_charge_id,
        linked_attempt: row.linked_attempt,
      })),
    ).toEqual(
      unmatched.map((item) => ({
        telegram_id: item.telegramId,
        kind: "unmatched_payment",
        reason: item.reason,
        status: "pending",
        charge: item.chargeId,
        linked_attempt: item.linkedAttempt,
      })),
    );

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
        order_state: "awaiting_deposit",
        attempt_status: "active",
        obligation_status: "unpaid",
        allocation_status: "allocated",
      },
    ]);
    const ledger = await client.query(
      `SELECT amount FROM wallet_walletledgerentry
       WHERE customer_id = $1 ORDER BY id`,
      [customerId],
    );
    expect(ledger.rows.map((row) => row.amount)).toEqual([100]);
    const receipts = await client.query(
      `SELECT count(*)::int AS count FROM payments_paymentreceipt
       WHERE customer_id IN ($1, $2)`,
      [customerId, otherCustomerId],
    );
    expect(receipts.rows).toEqual([{ count: 0 }]);
  } finally {
    await client.end();
  }
}, 30_000);
