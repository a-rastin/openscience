import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Pre-checkout matches the active invoice and approves once while keeping the obligation unpaid without spending", async () => {
  const state = readHarnessState();
  const senderId = "960201";
  const otherId = "960202";
  const displayName = "مشتری 960201";
  const reference = "opaque-order-960201";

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
  ) => {
    const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${state.botApiToken}`,
        "Content-Type": "application/json",
        "X-Telegram-Sender-Id": sender,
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
    const order = await client.query(
      `INSERT INTO orders_order
         (customer_id, reference, title, researcher_name, offering, state, intake_completed)
       VALUES ($1, $2, $3, $4, 'thesis_proposal', 'awaiting_deposit', TRUE)
       RETURNING id::int AS id`,
      [customerId, reference, "پروپوزال", "پژوهشگر"],
    );
    const quote = await client.query(
      `INSERT INTO quotes_quote (order_id, option, total, duration)
       VALUES ($1, 'rush', 850, 3) RETURNING id::int AS id`,
      [order.rows[0].id],
    );
    await client.query(
      `INSERT INTO payments_paymentobligation (quote_id, kind, amount, status)
       VALUES ($1, 'deposit', 425, 'unpaid'), ($1, 'final_payment', 425, 'unpaid')`,
      [quote.rows[0].id],
    );
    const grant = await client.query(
      `INSERT INTO wallet_walletgrant
         (customer_id, source_reference, amount, offering_scope, created_at)
       VALUES ($1, $2, 100, '[]'::jsonb, $3)
       RETURNING id::int AS id`,
      [customerId, `discount:CHECKOUT-${senderId}`, "2026-12-01T09:00:00Z"],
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
    const payload = started.body.invoice.payload as string;
    const attemptReference = started.body.attempt.reference as string;

    const precheckout = (
      sender: string,
      values: Record<string, unknown>,
      updateId: number,
    ) =>
      sendUpdate(
        sender,
        { kind: "pre_checkout_query", ...values },
        updateId,
      );

    const wrongPayload = await precheckout(
      senderId,
      {
        id: "pre-wrong-payload",
        currency: "XTR",
        total_amount: 325,
        invoice_payload: "not-the-active-payload",
      },
      9602101,
    );
    expect(wrongPayload.status).toBe(200);
    expect(wrongPayload.body).toMatchObject({ ok: false });
    expect(wrongPayload.body.reason).toEqual(expect.any(String));

    const wrongPayer = await precheckout(
      otherId,
      {
        id: "pre-wrong-payer",
        currency: "XTR",
        total_amount: 325,
        invoice_payload: payload,
      },
      9602102,
    );
    expect(wrongPayer.status).toBe(200);
    expect(wrongPayer.body).toMatchObject({ ok: false });

    const wrongCurrency = await precheckout(
      senderId,
      {
        id: "pre-wrong-currency",
        currency: "USD",
        total_amount: 325,
        invoice_payload: payload,
      },
      9602103,
    );
    expect(wrongCurrency.status).toBe(200);
    expect(wrongCurrency.body).toMatchObject({ ok: false });

    const wrongAmount = await precheckout(
      senderId,
      {
        id: "pre-wrong-amount",
        currency: "XTR",
        total_amount: 324,
        invoice_payload: payload,
      },
      9602104,
    );
    expect(wrongAmount.status).toBe(200);
    expect(wrongAmount.body).toMatchObject({ ok: false });

    const beforeApproval = await client.query(
      `SELECT approved_at FROM payments_paymentattempt WHERE reference = $1`,
      [attemptReference],
    );
    expect(beforeApproval.rows[0].approved_at).toBeNull();

    const approved = await precheckout(
      senderId,
      {
        id: "pre-approved",
        currency: "XTR",
        total_amount: 325,
        invoice_payload: payload,
      },
      9602105,
    );
    expect(approved.status).toBe(200);
    expect(approved.body).toEqual({ ok: true });

    const identicalRetry = await precheckout(
      senderId,
      {
        id: "pre-approved",
        currency: "XTR",
        total_amount: 325,
        invoice_payload: payload,
      },
      9602106,
    );
    expect(identicalRetry.status).toBe(200);
    expect(identicalRetry.body).toEqual({ ok: true });

    const competingApproval = await precheckout(
      senderId,
      {
        id: "pre-competing",
        currency: "XTR",
        total_amount: 325,
        invoice_payload: payload,
      },
      9602107,
    );
    expect(competingApproval.status).toBe(200);
    expect(competingApproval.body).toMatchObject({ ok: false });

    const attempt = await client.query(
      `SELECT status, approved_at, approval_evidence
       FROM payments_paymentattempt WHERE reference = $1`,
      [attemptReference],
    );
    expect(attempt.rows[0].status).toBe("active");
    expect(attempt.rows[0].approved_at).not.toBeNull();
    expect(attempt.rows[0].approval_evidence).toMatchObject({
      query_id: "pre-approved",
    });
    const obligation = await client.query(
      `SELECT status FROM payments_paymentobligation
       WHERE quote_id = $1 AND kind = 'deposit'`,
      [quote.rows[0].id],
    );
    expect(obligation.rows).toEqual([{ status: "unpaid" }]);
    const ledger = await client.query(
      `SELECT amount FROM wallet_walletledgerentry
       WHERE customer_id = $1 ORDER BY id`,
      [customerId],
    );
    expect(ledger.rows.map((row) => row.amount)).toEqual([100]);
    const allocations = await client.query(
      `SELECT status FROM wallet_walletallocation
       WHERE attempt_reference = $1`,
      [attemptReference],
    );
    expect(allocations.rows).toEqual([{ status: "allocated" }]);
  } finally {
    await client.end();
  }
}, 30_000);
