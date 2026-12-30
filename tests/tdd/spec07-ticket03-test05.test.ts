import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Refunding the first Deposit keeps the original cutoff and blocks new links after restart", async () => {
  const state = readHarnessState();
  const inviterA = "973501";
  const inviterB = "973502";
  const unattributedU = "973503";
  const attributedV = "973504";
  const everyone = [inviterA, inviterB, unattributedU, attributedV];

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
    const idA = await idFor(inviterA);
    const idU = await idFor(unattributedU);
    const idV = await idFor(attributedV);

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
    const tokenA = await tokenFor(inviterA);
    const tokenB = await tokenFor(inviterB);

    const seedExternalDeposit = async (
      customerId: number,
      reference: string,
    ) => {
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
        [customerId, `discount:REFUND-${reference}`, "2026-12-01T09:00:00Z"],
      );
      await client.query(
        `INSERT INTO wallet_walletledgerentry
           (customer_id, grant_id, amount, created_at)
         VALUES ($1, $2, 100, $3)`,
        [customerId, grant.rows[0].id, "2026-12-01T09:00:00Z"],
      );
      return {
        orderId: order.rows[0].id as number,
        depositObligationId,
      };
    };

    const settleExternalDeposit = async (
      sender: string,
      reference: string,
      chargeId: string,
    ) => {
      const started = await sendUpdate(sender, {
        kind: "callback",
        text: `pay:deposit:${reference}`,
      });
      expect(started.status).toBe(200);
      const payload = started.body.invoice.payload as string;
      const approved = await sendUpdate(sender, {
        kind: "pre_checkout_query",
        id: `pre-${reference}`,
        currency: "XTR",
        total_amount: 325,
        invoice_payload: payload,
      });
      expect(approved.body).toEqual({ ok: true });
      const settled = await sendUpdate(sender, {
        kind: "successful_payment",
        currency: "XTR",
        total_amount: 325,
        invoice_payload: payload,
        telegram_payment_charge_id: chargeId,
        provider_payment_charge_id: `provider-${chargeId}`,
      });
      expect(settled.status).toBe(200);
      expect(settled.body).toMatchObject({ view: "order_detail" });
    };

    const cutoffFor = async (customerId: number) => {
      const result = await client.query(
        `SELECT first_deposit_settled_at::text AS cutoff
         FROM access_customer WHERE id = $1`,
        [customerId],
      );
      return result.rows[0].cutoff as string | null;
    };
    const invitationsFor = async (customerId: number) => {
      const result = await client.query(
        `SELECT inviter_id::int AS inviter_id, invited_id::int AS invited_id,
                created_at::text AS created_at
         FROM referrals_invitation WHERE invited_id = $1`,
        [customerId],
      );
      return result.rows;
    };
    const statisticsFor = async (sender: string) => {
      const response = await sendUpdate(sender, {
        kind: "callback",
        text: "view:statistics",
      });
      expect(response.status).toBe(200);
      return response.body as {
        invited_customer_count: number;
        rewards: number;
      };
    };

    const attributed = await sendUpdate(attributedV, {
      kind: "message",
      text: `/start ${tokenA}`,
    });
    expect(attributed.status).toBe(200);
    expect(attributed.body).toMatchObject({ view: "menu" });
    const originalAttribution = await invitationsFor(idV);
    expect(originalAttribution).toEqual([
      {
        inviter_id: idA,
        invited_id: idV,
        created_at: expect.any(String),
      },
    ]);
    expect(await invitationsFor(idU)).toEqual([]);

    const uOrder = await seedExternalDeposit(
      idU,
      "opaque-order-973503",
    );
    const vOrder = await seedExternalDeposit(
      idV,
      "opaque-order-973504",
    );
    await settleExternalDeposit(
      unattributedU,
      "opaque-order-973503",
      "charge-973503",
    );
    await settleExternalDeposit(
      attributedV,
      "opaque-order-973504",
      "charge-973504",
    );
    const cutoffU = await cutoffFor(idU);
    const cutoffV = await cutoffFor(idV);
    expect(cutoffU).not.toBeNull();
    expect(cutoffV).not.toBeNull();

    const recordCompletedRefund = async (
      orderId: number,
      obligationId: number,
      chargeId: string,
    ) => {
      await client.query(
        "UPDATE orders_order SET state = 'awaiting_deposit' WHERE id = $1",
        [orderId],
      );
      await client.query(
        `UPDATE payments_paymentobligation SET status = 'refunded'
         WHERE id = $1`,
        [obligationId],
      );
      const work = await client.query(
        `INSERT INTO outbox_outboxwork
           (work_type, effect_key, target_version, payload, attempt_count,
            next_retry_at, completed_at, created_at, outcome, status,
            failure_reason)
         VALUES ('refund', $1, 1, $2::jsonb, 1, NOW(), NOW(), NOW(),
                 '{"state":"succeeded","action":"refund_stars","evidence":"reconciled"}'::jsonb,
                 'completed', '')
         RETURNING id`,
        [
          `refund:${chargeId}`,
          JSON.stringify({
            telegram_payment_charge_id: chargeId,
          }),
        ],
      );
      await client.query(
        `INSERT INTO outbox_refundportion
           (work_id, portion_key, telegram_payment_charge_id, status, evidence,
            updated_at)
         VALUES ($1, $2, $3, 'completed', '{"state":"completed"}'::jsonb, NOW())`,
        [work.rows[0].id, chargeId, chargeId],
      );
    };
    await recordCompletedRefund(
      uOrder.orderId,
      uOrder.depositObligationId,
      "charge-973503",
    );
    await recordCompletedRefund(
      vOrder.orderId,
      vOrder.depositObligationId,
      "charge-973504",
    );

    expect(await cutoffFor(idU)).toBe(cutoffU);
    expect(await cutoffFor(idV)).toBe(cutoffV);

    const retryU = await sendUpdate(unattributedU, {
      kind: "message",
      text: `/start ${tokenA}`,
    });
    expect(retryU.status).toBe(200);
    expect(retryU.body).toMatchObject({ view: "menu" });
    expect(await invitationsFor(idU)).toEqual([]);

    const retryV = await sendUpdate(attributedV, {
      kind: "message",
      text: `/start ${tokenB}`,
    });
    expect(retryV.status).toBe(200);
    expect(retryV.body).toMatchObject({ view: "menu" });
    expect(await invitationsFor(idV)).toEqual(originalAttribution);
    expect(await statisticsFor(inviterA)).toMatchObject({
      invited_customer_count: 1,
      rewards: 0,
    });
    expect(await statisticsFor(inviterB)).toMatchObject({
      invited_customer_count: 0,
      rewards: 0,
    });

    const restarted = await fetch(
      `${state.telegramApiBaseUrl}/__control/restart-server?wallet=test`,
      { method: "POST" },
    );
    expect(restarted.status).toBe(200);

    expect(await cutoffFor(idU)).toBe(cutoffU);
    expect(await cutoffFor(idV)).toBe(cutoffV);
    const retryUAfterRestart = await sendUpdate(unattributedU, {
      kind: "message",
      text: `/start ${tokenB}`,
    });
    expect(retryUAfterRestart.status).toBe(200);
    expect(retryUAfterRestart.body).toMatchObject({ view: "menu" });
    expect(await invitationsFor(idU)).toEqual([]);
    const retryVAfterRestart = await sendUpdate(attributedV, {
      kind: "message",
      text: `/start ${tokenB}`,
    });
    expect(retryVAfterRestart.status).toBe(200);
    expect(retryVAfterRestart.body).toMatchObject({ view: "menu" });
    expect(await invitationsFor(idV)).toEqual(originalAttribution);
    expect(await statisticsFor(inviterA)).toMatchObject({
      invited_customer_count: 1,
      rewards: 0,
    });
    expect(await statisticsFor(inviterB)).toMatchObject({
      invited_customer_count: 0,
      rewards: 0,
    });
  } finally {
    await client.end();
  }
}, 30_000);
