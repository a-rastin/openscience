import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Referral Rewards link each Order to its Final Payment and distinct grant while strangers and indirect inviters earn nothing", async () => {
  const state = readHarnessState();
  const inviterOfInviter = "974501";
  const inviter = "974502";
  const invited = "974503";
  const unattributed = "974504";
  const everyone = [inviterOfInviter, inviter, invited, unattributed];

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
      memberships: Object.fromEntries(
        everyone.map((sender) => [sender, { status: "member" }]),
      ),
    });
    for (const sender of everyone) {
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
    const inviterOfInviterId = await idFor(inviterOfInviter);
    const inviterId = await idFor(inviter);
    const invitedId = await idFor(invited);
    const unattributedId = await idFor(unattributed);

    const tokenFor = async (sender: string) => {
      const response = await sendUpdate(sender, {
        kind: "callback",
        text: "view:invitations",
      });
      expect(response.status).toBe(200);
      return new URL(response.body.link as string).searchParams.get(
        "start",
      ) as string;
    };
    const tokenInviterOfInviter = await tokenFor(inviterOfInviter);
    const tokenInviter = await tokenFor(inviter);

    expect(
      (
        await sendUpdate(inviter, {
          kind: "message",
          text: `/start ${tokenInviterOfInviter}`,
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await sendUpdate(invited, {
          kind: "message",
          text: `/start ${tokenInviter}`,
        })
      ).status,
    ).toBe(200);

    const addCredit = async (customerId: number, suffix: string) => {
      const grant = await client.query(
        `INSERT INTO wallet_walletgrant
           (customer_id, source_reference, amount, offering_scope, created_at)
         VALUES ($1, $2, 425, '[]'::jsonb, '2026-12-01T09:00:00Z')
         RETURNING id::int AS id`,
        [customerId, `discount:${suffix}`],
      );
      await client.query(
        `INSERT INTO wallet_walletledgerentry
           (customer_id, grant_id, amount, created_at)
         VALUES ($1, $2, 425, '2026-12-01T09:00:00Z')`,
        [customerId, grant.rows[0].id],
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

    const settleCreditFinalPayment = async (
      sender: string,
      reference: string,
      updateId: number,
      retryKey: string,
    ) => {
      const started = await sendUpdate(
        sender,
        { kind: "callback", text: `pay:final_payment:${reference}` },
        updateId,
        retryKey,
      );
      expect(started.status).toBe(200);
      expect(started.body).toMatchObject({ view: "order_detail" });
    };

    const firstRef = "opaque-order-974503-first";
    const secondRef = "opaque-order-974503-second";
    const unattributedRef = "opaque-order-974504";
    const firstOrder = await seedReadyOrder(invitedId, firstRef, "974503-first");
    const secondOrder = await seedReadyOrder(
      invitedId,
      secondRef,
      "974503-second",
    );
    await seedReadyOrder(unattributedId, unattributedRef, "974504");
    await addCredit(invitedId, "CREDIT-974503-A");
    await addCredit(invitedId, "CREDIT-974503-B");
    await addCredit(unattributedId, "CREDIT-974504");

    await settleCreditFinalPayment(invited, firstRef, 9745021, "final-974503-a");
    await settleCreditFinalPayment(invited, secondRef, 9745022, "final-974503-b");
    await settleCreditFinalPayment(
      unattributed,
      unattributedRef,
      9745023,
      "final-974504-a",
    );

    const rewards = await client.query(
      `SELECT r.order_id::int AS order_id, r.inviter_id::int AS inviter_id,
              r.credits, r.obligation_id::int AS obligation_id,
              r.grant_id::int AS grant_id,
              ob.kind AS obligation_kind,
              q.order_id::int AS obligation_order_id,
              g.customer_id::int AS grant_customer_id, g.amount AS grant_amount
       FROM referrals_reward r
       JOIN payments_paymentobligation ob ON ob.id = r.obligation_id
       JOIN quotes_quote q ON q.id = ob.quote_id
       JOIN wallet_walletgrant g ON g.id = r.grant_id
       WHERE r.inviter_id = $1
       ORDER BY r.order_id, r.id`,
      [inviterId],
    );
    expect(rewards.rows).toEqual([
      {
        order_id: firstOrder.orderId,
        inviter_id: inviterId,
        credits: 100,
        obligation_id: firstOrder.finalObligationId,
        grant_id: expect.any(Number),
        obligation_kind: "final_payment",
        obligation_order_id: firstOrder.orderId,
        grant_customer_id: inviterId,
        grant_amount: 100,
      },
      {
        order_id: secondOrder.orderId,
        inviter_id: inviterId,
        credits: 100,
        obligation_id: secondOrder.finalObligationId,
        grant_id: expect.any(Number),
        obligation_kind: "final_payment",
        obligation_order_id: secondOrder.orderId,
        grant_customer_id: inviterId,
        grant_amount: 100,
      },
    ]);
    expect(rewards.rows[0].grant_id).not.toBe(rewards.rows[1].grant_id);

    const counts = await client.query(
      `SELECT (SELECT count(*)::int FROM referrals_reward
               WHERE order_id = (SELECT id FROM orders_order WHERE reference = $1)
              ) AS unattributed_rewards,
              (SELECT count(*)::int FROM referrals_reward
               WHERE inviter_id = $2) AS indirect_rewards,
              (SELECT count(*)::int FROM wallet_walletgrant
               WHERE customer_id = $2) AS indirect_grants`,
      [unattributedRef, inviterOfInviterId],
    );
    expect(counts.rows).toEqual([
      {
        unattributed_rewards: 0,
        indirect_rewards: 0,
        indirect_grants: 0,
      },
    ]);

    const indirectStatistics = await sendUpdate(inviterOfInviter, {
      kind: "callback",
      text: "view:statistics",
    });
    expect(indirectStatistics.status).toBe(200);
    expect(indirectStatistics.body).toMatchObject({
      view: "statistics",
      invited_customer_count: 1,
      rewards: 0,
    });
    const indirectWallet = await sendUpdate(inviterOfInviter, {
      kind: "callback",
      text: "view:wallet",
    });
    expect(indirectWallet.status).toBe(200);
    expect(indirectWallet.body.balance).toEqual({
      available: 0,
      allocated: 0,
    });
    const directStatistics = await sendUpdate(inviter, {
      kind: "callback",
      text: "view:statistics",
    });
    expect(directStatistics.status).toBe(200);
    expect(directStatistics.body).toMatchObject({
      view: "statistics",
      invited_customer_count: 1,
      rewards: 200,
    });
  } finally {
    await client.end();
  }
}, 45_000);
