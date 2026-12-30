import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("A real invitation before Deposits earns 200 Stars from two Final Payments and shows in Persian statistics", async () => {
  const state = readHarnessState();
  const inviterId = "974401";
  const invitedId = "974402";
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
        [inviterId]: { status: "member" },
        [invitedId]: { status: "member" },
      },
    });
    for (const sender of [inviterId, invitedId]) {
      expect(
        (await sendUpdate(sender, { kind: "message", text: "/start" })).status,
      ).toBe(200);
    }
    const idFor = async (sender: string) => {
      const result = await client.query(
        "SELECT id::int AS id FROM access_customer WHERE telegram_id = $1",
        [sender],
      );
      return result.rows[0].id as number;
    };
    const inviterCustomerId = await idFor(inviterId);
    const invitedCustomerId = await idFor(invitedId);

    const invitations = await sendUpdate(inviterId, {
      kind: "callback",
      text: "view:invitations",
    });
    expect(invitations.status).toBe(200);
    const token = new URL(
      invitations.body.link as string,
    ).searchParams.get("start") as string;
    const entered = await sendUpdate(invitedId, {
      kind: "message",
      text: `/start ${token}`,
    });
    expect(entered.status).toBe(200);
    expect(entered.body).toMatchObject({ view: "menu" });

    const seedOrder = async (reference: string, suffix: string) => {
      const order = await client.query(
        `INSERT INTO orders_order
           (customer_id, reference, title, researcher_name, offering, state,
            intake_completed)
         VALUES ($1, $2, 'پروپوزال فوری', 'پژوهشگر', 'thesis_proposal',
                 'awaiting_deposit', TRUE)
         RETURNING id::int AS id`,
        [invitedCustomerId, reference],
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
         VALUES ($1, 'deposit', 425, 'unpaid'),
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
         VALUES ($1, $2, 'archive', TRUE, $3, 'checksum', 100)`,
        [orderId, `archive-${suffix}`, `/private/archive-${suffix}`],
      );
      return { orderId, finalObligationId };
    };

    const addCredit = async (amount: number, suffix: string) => {
      const grant = await client.query(
        `INSERT INTO wallet_walletgrant
           (customer_id, source_reference, amount, offering_scope, created_at)
         VALUES ($1, $2, $3, '[]'::jsonb, '2026-12-01T09:00:00Z')
         RETURNING id::int AS id`,
        [invitedCustomerId, `discount:${suffix}`, amount],
      );
      await client.query(
        `INSERT INTO wallet_walletledgerentry
           (customer_id, grant_id, amount, created_at)
         VALUES ($1, $2, $3, '2026-12-01T09:00:00Z')`,
        [invitedCustomerId, grant.rows[0].id, amount],
      );
    };

    const settleExternalDeposit = async (
      reference: string,
      chargeId: string,
    ) => {
      const started = await sendUpdate(invitedId, {
        kind: "callback",
        text: `pay:deposit:${reference}`,
      });
      expect(started.status).toBe(200);
      const payload = started.body.invoice.payload as string;
      const approved = await sendUpdate(invitedId, {
        kind: "pre_checkout_query",
        id: `pre-${reference}`,
        currency: "XTR",
        total_amount: 425,
        invoice_payload: payload,
      });
      expect(approved.body).toEqual({ ok: true });
      const settled = await sendUpdate(invitedId, {
        kind: "successful_payment",
        currency: "XTR",
        total_amount: 425,
        invoice_payload: payload,
        telegram_payment_charge_id: chargeId,
        provider_payment_charge_id: `provider-${chargeId}`,
      });
      expect(settled.status).toBe(200);
      expect(settled.body).toMatchObject({ view: "order_detail" });
    };

    const creditOrderRef = "opaque-order-974402-credit";
    const creditOrder = await seedOrder(creditOrderRef, "974402-credit");
    await settleExternalDeposit(creditOrderRef, "charge-974402-deposit-a");
    const externalOrderRef = "opaque-order-974402-external";
    const externalOrder = await seedOrder(
      externalOrderRef,
      "974402-external",
    );
    await settleExternalDeposit(externalOrderRef, "charge-974402-deposit-b");
    await client.query(
      "UPDATE orders_order SET state = 'ready_for_final_payment' WHERE id = ANY($1::int[])",
      [[creditOrder.orderId, externalOrder.orderId]],
    );

    await addCredit(425, "CREDIT-974402-A");
    const creditSettled = await sendUpdate(
      invitedId,
      { kind: "callback", text: `pay:final_payment:${creditOrderRef}` },
      9744021,
      "final-974402-a",
    );
    expect(creditSettled.status).toBe(200);
    expect(creditSettled.body).toMatchObject({ view: "order_detail" });

    await addCredit(100, "CREDIT-974402-B");
    const externalStarted = await sendUpdate(invitedId, {
      kind: "callback",
      text: `pay:final_payment:${externalOrderRef}`,
    });
    expect(externalStarted.status).toBe(200);
    expect(externalStarted.body.funding).toEqual({
      amount_due: 425,
      credit_applied: 100,
      external_amount: 325,
    });
    const externalPayload = externalStarted.body.invoice.payload as string;
    const externalApproved = await sendUpdate(invitedId, {
      kind: "pre_checkout_query",
      id: "pre-974402-final",
      currency: "XTR",
      total_amount: 325,
      invoice_payload: externalPayload,
    });
    expect(externalApproved.body).toEqual({ ok: true });
    const externalSettled = await sendUpdate(
      invitedId,
      {
        kind: "successful_payment",
        currency: "XTR",
        total_amount: 325,
        invoice_payload: externalPayload,
        telegram_payment_charge_id: "charge-974402-final",
        provider_payment_charge_id: "provider-974402-final",
      },
      9744022,
      "final-974402-b",
    );
    expect(externalSettled.status).toBe(200);
    expect(externalSettled.body).toMatchObject({ view: "order_detail" });

    const rewards = await client.query(
      `SELECT r.order_id::int AS order_id, r.inviter_id::int AS inviter_id,
              r.credits, r.obligation_id::int AS obligation_id,
              r.grant_id::int AS grant_id,
              g.customer_id::int AS grant_customer_id, g.amount AS grant_amount,
              g.offering_scope, g.source_reference,
              ob.kind AS obligation_kind, ob.status AS obligation_status
       FROM referrals_reward r
       JOIN wallet_walletgrant g ON g.id = r.grant_id
       JOIN payments_paymentobligation ob ON ob.id = r.obligation_id
       WHERE r.inviter_id = $1
       ORDER BY r.id`,
      [inviterCustomerId],
    );
    expect(rewards.rows).toEqual([
      {
        order_id: creditOrder.orderId,
        inviter_id: inviterCustomerId,
        credits: 100,
        obligation_id: creditOrder.finalObligationId,
        grant_id: expect.any(Number),
        grant_customer_id: inviterCustomerId,
        grant_amount: 100,
        offering_scope: [],
        source_reference: `referral-reward:${creditOrderRef}`,
        obligation_kind: "final_payment",
        obligation_status: "paid",
      },
      {
        order_id: externalOrder.orderId,
        inviter_id: inviterCustomerId,
        credits: 100,
        obligation_id: externalOrder.finalObligationId,
        grant_id: expect.any(Number),
        grant_customer_id: inviterCustomerId,
        grant_amount: 100,
        offering_scope: [],
        source_reference: `referral-reward:${externalOrderRef}`,
        obligation_kind: "final_payment",
        obligation_status: "paid",
      },
    ]);
    expect(rewards.rows[0].grant_id).not.toBe(rewards.rows[1].grant_id);

    const inviterWallet = await sendUpdate(inviterId, {
      kind: "callback",
      text: "view:wallet",
    });
    expect(inviterWallet.status).toBe(200);
    expect(inviterWallet.body.balance).toEqual({
      available: 200,
      allocated: 0,
    });
    const inviterLedger = await client.query(
      `SELECT amount FROM wallet_walletledgerentry
       WHERE customer_id = $1 ORDER BY id`,
      [inviterCustomerId],
    );
    expect(inviterLedger.rows.map((row) => row.amount)).toEqual([100, 100]);
    const statistics = await sendUpdate(inviterId, {
      kind: "callback",
      text: "view:statistics",
    });
    expect(statistics.status).toBe(200);
    expect(statistics.body).toMatchObject({
      view: "statistics",
      invited_customer_count: 1,
      rewards: 200,
    });
    expect(statistics.body.message).toMatch(persian);
    expect(statistics.body.message).toContain("200");
  } finally {
    await client.end();
  }
}, 45_000);
