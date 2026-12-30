import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Only a verified payer, approved payload, XTR amount and charge ID settle while original funding and evidence stay preserved", async () => {
  const state = readHarnessState();
  const senderId = "962201";
  const otherId = "962202";
  const displayName = "مشتری 962201";
  const reference = "opaque-order-962201";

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
    const other = await client.query(
      "SELECT id::int AS id FROM access_customer WHERE telegram_id = $1",
      [otherId],
    );
    const otherCustomerId = other.rows[0].id as number;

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
      [customerId, `discount:MATCH100-${senderId}`, "2026-12-01T09:00:00Z"],
    );
    const grantId = grant.rows[0].id as number;
    await client.query(
      `INSERT INTO wallet_walletledgerentry
         (customer_id, grant_id, amount, created_at)
       VALUES ($1, $2, 100, $3)`,
      [customerId, grantId, "2026-12-01T09:00:00Z"],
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
        id: "pre-962201",
        currency: "XTR",
        total_amount: 325,
        invoice_payload: payload,
      },
      9622011,
    );
    expect(approved.body).toEqual({ ok: true });

    const assertUnsettled = async () => {
      const stateRows = await client.query(
        `SELECT ord.state AS order_state,
                att.status AS attempt_status,
                ob.status AS obligation_status,
                al.status AS allocation_status,
                (SELECT count(*)::int FROM payments_paymentreceipt
                 WHERE customer_id = $2 OR customer_id = $3) AS receipt_count
         FROM payments_paymentattempt att
         JOIN payments_paymentobligation ob ON ob.id = att.obligation_id
         JOIN quotes_quote q ON q.id = ob.quote_id
         JOIN orders_order ord ON ord.id = q.order_id
         JOIN wallet_walletallocation al ON al.attempt_reference = att.reference
         WHERE att.reference = $1`,
        [attemptReference, customerId, otherCustomerId],
      );
      expect(stateRows.rows).toEqual([
        {
          order_state: "awaiting_deposit",
          attempt_status: "active",
          obligation_status: "unpaid",
          allocation_status: "allocated",
          receipt_count: 0,
        },
      ]);
      const ledger = await client.query(
        `SELECT amount FROM wallet_walletledgerentry
         WHERE customer_id = $1 ORDER BY id`,
        [customerId],
      );
      expect(ledger.rows.map((row) => row.amount)).toEqual([100]);
    };

    const success = (
      sender: string,
      values: Record<string, unknown>,
      updateId: number,
    ) =>
      sendUpdate(
        sender,
        { kind: "successful_payment", ...values },
        updateId,
      );

    expect(
      (
        await success(
          otherId,
          {
            currency: "XTR",
            total_amount: 325,
            invoice_payload: payload,
            telegram_payment_charge_id: "charge-962201-wrong-payer",
          },
          9622012,
        )
      ).status,
    ).toBe(200);
    await assertUnsettled();

    expect(
      (
        await success(
          senderId,
          {
            currency: "XTR",
            total_amount: 325,
            invoice_payload: "not-the-approved-payload",
            telegram_payment_charge_id: "charge-962201-wrong-payload",
          },
          9622013,
        )
      ).status,
    ).toBe(200);
    await assertUnsettled();

    expect(
      (
        await success(
          senderId,
          {
            currency: "USD",
            total_amount: 325,
            invoice_payload: payload,
            telegram_payment_charge_id: "charge-962201-wrong-currency",
          },
          9622014,
        )
      ).status,
    ).toBe(200);
    await assertUnsettled();

    expect(
      (
        await success(
          senderId,
          {
            currency: "XTR",
            total_amount: 324,
            invoice_payload: payload,
            telegram_payment_charge_id: "charge-962201-wrong-amount",
          },
          9622015,
        )
      ).status,
    ).toBe(200);
    await assertUnsettled();

    expect(
      (
        await success(
          senderId,
          {
            currency: "XTR",
            total_amount: 325,
            invoice_payload: payload,
          },
          9622016,
        )
      ).status,
    ).toBe(200);
    await assertUnsettled();

    expect(
      (
        await success(
          senderId,
          {
            currency: "XTR",
            total_amount: 325,
            invoice_payload: payload,
            telegram_payment_charge_id: "",
          },
          9622017,
        )
      ).status,
    ).toBe(200);
    await assertUnsettled();

    const acceptedEvidence = {
      currency: "XTR",
      total_amount: 325,
      invoice_payload: payload,
      telegram_payment_charge_id: "charge-962201-ok",
      provider_payment_charge_id: "provider-962201-ok",
      subscription_expiration_date: 1893456000,
    };
    const settled = await success(senderId, acceptedEvidence, 9622018);
    expect(settled.status).toBe(200);
    expect(settled.body).toMatchObject({ view: "order_detail" });
    expect(String(settled.body.message)).toContain("در انتظار بررسی");

    const receipt = await client.query(
      `SELECT customer_id::int AS customer_id,
              attempt_id::int AS attempt_id,
              amount, credit_applied, currency, invoice_payload,
              telegram_payment_charge_id, provider_payment_charge_id,
              evidence
       FROM payments_paymentreceipt
       WHERE telegram_payment_charge_id = $1`,
      ["charge-962201-ok"],
    );
    expect(receipt.rows).toHaveLength(1);
    expect(receipt.rows[0]).toMatchObject({
      customer_id: customerId,
      attempt_id: expect.any(Number),
      amount: 325,
      credit_applied: 100,
      currency: "XTR",
      invoice_payload: payload,
      telegram_payment_charge_id: "charge-962201-ok",
      provider_payment_charge_id: "provider-962201-ok",
    });
    expect(receipt.rows[0].evidence).toMatchObject(acceptedEvidence);

    const preserved = await client.query(
      `SELECT att.reference, att.credit_applied, att.external_amount,
              att.invoice_payload, att.approval_evidence,
              res.amount_due, res.stars_due,
              al.grant_id::int AS grant_id, al.amount AS allocation_amount,
              al.status AS allocation_status
       FROM payments_paymentattempt att
       JOIN wallet_walletreservation res ON res.attempt_reference = att.reference
       JOIN wallet_walletallocation al ON al.attempt_reference = att.reference
       WHERE att.reference = $1`,
      [attemptReference],
    );
    expect(preserved.rows).toEqual([
      {
        reference: attemptReference,
        credit_applied: 100,
        external_amount: 325,
        invoice_payload: payload,
        approval_evidence: expect.objectContaining({ query_id: "pre-962201" }),
        amount_due: 425,
        stars_due: 325,
        grant_id: grantId,
        allocation_amount: 100,
        allocation_status: "spent",
      },
    ]);
  } finally {
    await client.end();
  }
}, 30_000);
