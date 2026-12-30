import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("An attributed Customer earns one 100-Star Referral Reward per settled Order linked to its settlement and grant", async () => {
  const state = readHarnessState();
  const invitedId = "965401";
  const inviterId = "965402";
  const unattributedId = "965403";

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
        [invitedId]: { status: "member" },
        [inviterId]: { status: "member" },
        [unattributedId]: { status: "member" },
      },
    });
    for (const sender of [invitedId, inviterId, unattributedId]) {
      expect(
        (await sendUpdate(sender, { kind: "message", text: "/start" })).status,
      ).toBe(200);
    }
    const customerIdFor = async (sender: string) => {
      const result = await client.query(
        "SELECT id::int AS id FROM access_customer WHERE telegram_id = $1",
        [sender],
      );
      return result.rows[0].id as number;
    };
    const invitedCustomerId = await customerIdFor(invitedId);
    const inviterCustomerId = await customerIdFor(inviterId);
    const unattributedCustomerId = await customerIdFor(unattributedId);

    await client.query(
      `INSERT INTO referrals_invitation (inviter_id, invited_id, created_at)
       VALUES ($1, $2, NOW())`,
      [inviterCustomerId, invitedCustomerId],
    );

    const addCredit = async (
      customerId: number,
      amount: number,
      suffix: string,
    ) => {
      const grant = await client.query(
        `INSERT INTO wallet_walletgrant
           (customer_id, source_reference, amount, offering_scope, created_at)
         VALUES ($1, $2, $3, '[]'::jsonb, '2026-12-01T09:00:00Z')
         RETURNING id::int AS id`,
        [customerId, `discount:${suffix}`, amount],
      );
      await client.query(
        `INSERT INTO wallet_walletledgerentry
           (customer_id, grant_id, amount, created_at)
         VALUES ($1, $2, $3, '2026-12-01T09:00:00Z')`,
        [customerId, grant.rows[0].id, amount],
      );
    };

    const seedReadyOrder = async (
      customerId: number,
      reference: string,
      suffix: string,
    ) => {
      const order = await client.query(
        `INSERT INTO orders_order
           (customer_id, reference, title, researcher_name, offering, state,
            intake_completed)
         VALUES ($1, $2, 'پروپوزال فوری', 'پژوهشگر', 'thesis_proposal',
                 'ready_for_final_payment', TRUE)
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
      const obligations = await client.query(
        `INSERT INTO payments_paymentobligation (quote_id, kind, amount, status)
         VALUES ($1, 'deposit', 425, 'paid'),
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

    const creditOrderRef = "opaque-order-965401-credit";
    const creditOrder = await seedReadyOrder(
      invitedCustomerId,
      creditOrderRef,
      "965401-credit",
    );
    await addCredit(invitedCustomerId, 425, `CREDIT-${invitedId}-A`);
    const creditSettled = await sendUpdate(
      invitedId,
      { kind: "callback", text: `pay:final_payment:${creditOrderRef}` },
      9654011,
      "final-965401-a",
    );
    expect(creditSettled.status).toBe(200);
    expect(creditSettled.body).toMatchObject({ view: "order_detail" });

    const externalOrderRef = "opaque-order-965401-external";
    const externalOrder = await seedReadyOrder(
      invitedCustomerId,
      externalOrderRef,
      "965401-external",
    );
    await addCredit(invitedCustomerId, 100, `CREDIT-${invitedId}-B`);
    const started = await sendUpdate(invitedId, {
      kind: "callback",
      text: `pay:final_payment:${externalOrderRef}`,
    });
    expect(started.status).toBe(200);
    const payload = started.body.invoice.payload as string;
    const approved = await sendUpdate(
      invitedId,
      {
        kind: "pre_checkout_query",
        id: "pre-965401",
        currency: "XTR",
        total_amount: 325,
        invoice_payload: payload,
      },
      9654012,
    );
    expect(approved.body).toEqual({ ok: true });
    const externalSettled = await sendUpdate(
      invitedId,
      {
        kind: "successful_payment",
        currency: "XTR",
        total_amount: 325,
        invoice_payload: payload,
        telegram_payment_charge_id: "charge-965401",
        provider_payment_charge_id: "provider-965401",
      },
      9654013,
      "final-965401-b",
    );
    expect(externalSettled.status).toBe(200);
    expect(externalSettled.body).toMatchObject({ view: "order_detail" });

    const rewards = await client.query(
      `SELECT r.order_id::int AS order_id, r.inviter_id::int AS inviter_id,
              r.credits, r.obligation_id::int AS obligation_id,
              r.grant_id::int AS grant_id,
              g.customer_id::int AS grant_customer_id, g.amount AS grant_amount,
              g.offering_scope, g.source_reference
       FROM referrals_reward r
       JOIN wallet_walletgrant g ON g.id = r.grant_id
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
    const stats = await sendUpdate(inviterId, {
      kind: "callback",
      text: "view:statistics",
    });
    expect(stats.status).toBe(200);
    expect(stats.body).toMatchObject({
      view: "statistics",
      invited_customer_count: 1,
      rewards: 200,
    });

    const unattributedRef = "opaque-order-965403";
    await seedReadyOrder(unattributedCustomerId, unattributedRef, "965403");
    await addCredit(unattributedCustomerId, 425, `CREDIT-${unattributedId}`);
    const unattributedSettled = await sendUpdate(
      unattributedId,
      { kind: "callback", text: `pay:final_payment:${unattributedRef}` },
      9654031,
      "final-965403",
    );
    expect(unattributedSettled.status).toBe(200);
    expect(unattributedSettled.body).toMatchObject({ view: "order_detail" });
    const rewardCounts = await client.query(
      `SELECT (SELECT count(*)::int FROM referrals_reward
               WHERE inviter_id = $1) AS inviter_rewards,
              (SELECT count(*)::int FROM referrals_reward
               WHERE order_id = (
                 SELECT id FROM orders_order WHERE reference = $2
               )) AS unattributed_rewards,
              (SELECT count(*)::int FROM wallet_walletgrant
               WHERE customer_id = $3) AS inviter_grants`,
      [inviterCustomerId, unattributedRef, inviterCustomerId],
    );
    expect(rewardCounts.rows).toEqual([
      { inviter_rewards: 2, unattributed_rewards: 0, inviter_grants: 2 },
    ]);
  } finally {
    await client.end();
  }
}, 45_000);
