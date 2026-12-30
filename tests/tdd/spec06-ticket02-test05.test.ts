import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("First Deposit settlement preserves prior invitation attribution and keeps a cutoff that rejects later attribution after refunds", async () => {
  const state = readHarnessState();
  const inviterA = "962501";
  const invitedB = "962502";
  const inviterC = "962503";
  const invitedD = "962504";
  const raceCustomer = "962505";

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

  const sendUpdate = async (sender: string, body: Record<string, unknown>) => {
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

  const customerIdFor = async (sender: string) => {
    const result = await client.query(
      "SELECT id::int AS id FROM access_customer WHERE telegram_id = $1",
      [sender],
    );
    return result.rows[0].id as number;
  };

  const invitationToken = async (sender: string) => {
    const response = await sendUpdate(sender, {
      kind: "callback",
      text: "view:invitations",
    });
    expect(response.status).toBe(200);
    return new URL(response.body.link as string).searchParams.get(
      "start",
    ) as string;
  };

  const seedOrder = async (
    sender: string,
    suffix: string,
    grantAmount: number,
  ) => {
    const customerId = await customerIdFor(sender);
    const reference = `opaque-order-${suffix}`;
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
    if (grantAmount > 0) {
      const grant = await client.query(
        `INSERT INTO wallet_walletgrant
           (customer_id, source_reference, amount, offering_scope, created_at)
         VALUES ($1, $2, $3, '[]'::jsonb, $4)
         RETURNING id::int AS id`,
        [customerId, `discount:CUTOFF-${suffix}`, grantAmount, "2026-12-01T09:00:00Z"],
      );
      await client.query(
        `INSERT INTO wallet_walletledgerentry
           (customer_id, grant_id, amount, created_at)
         VALUES ($1, $2, $3, $4)`,
        [customerId, grant.rows[0].id, grantAmount, "2026-12-01T09:00:00Z"],
      );
    }
    return { customerId, reference, orderId: order.rows[0].id, quoteId: quote.rows[0].id };
  };

  const startApprovedDeposit = async (sender: string, reference: string) => {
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
    return payload;
  };

  try {
    const everyone = [
      inviterA,
      invitedB,
      inviterC,
      invitedD,
      raceCustomer,
    ];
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
    const idA = await customerIdFor(inviterA);
    const idB = await customerIdFor(invitedB);
    const idC = await customerIdFor(inviterC);
    const idD = await customerIdFor(invitedD);
    const idRace = await customerIdFor(raceCustomer);

    const tokenA = await invitationToken(inviterA);
    const tokenC = await invitationToken(inviterC);

    const prior = await sendUpdate(invitedB, {
      kind: "message",
      text: `/start ${tokenA}`,
    });
    expect(prior.status).toBe(200);
    const priorInvitation = await client.query(
      `SELECT inviter_id::int AS inviter_id, invited_id::int AS invited_id
       FROM referrals_invitation WHERE invited_id = $1`,
      [idB],
    );
    expect(priorInvitation.rows).toEqual([
      { inviter_id: idA, invited_id: idB },
    ]);

    const bOrder = await seedOrder(invitedB, "962502", 100);
    const bPayload = await startApprovedDeposit(invitedB, bOrder.reference);
    const bSettled = await sendUpdate(invitedB, {
      kind: "successful_payment",
      currency: "XTR",
      total_amount: 325,
      invoice_payload: bPayload,
      telegram_payment_charge_id: "charge-962502",
      provider_payment_charge_id: "provider-962502",
    });
    expect(bSettled.status).toBe(200);
    expect(bSettled.body).toMatchObject({ view: "order_detail" });

    const bCutoff = await client.query(
      "SELECT first_deposit_settled_at FROM access_customer WHERE id = $1",
      [idB],
    );
    expect(bCutoff.rows[0].first_deposit_settled_at).not.toBeNull();
    const bInvitations = await client.query(
      `SELECT inviter_id::int AS inviter_id, invited_id::int AS invited_id
       FROM referrals_invitation WHERE invited_id = $1`,
      [idB],
    );
    expect(bInvitations.rows).toEqual([
      { inviter_id: idA, invited_id: idB },
    ]);

    await client.query(
      `UPDATE orders_order SET state = 'awaiting_deposit' WHERE id = $1`,
      [bOrder.orderId],
    );
    await client.query(
      `UPDATE payments_paymentobligation SET status = 'refunded'
       WHERE quote_id = $1 AND kind = 'deposit'`,
      [bOrder.quoteId],
    );
    const lateForB = await sendUpdate(invitedB, {
      kind: "message",
      text: `/start ${tokenC}`,
    });
    expect(lateForB.status).toBe(200);
    const bAfterRefund = await client.query(
      `SELECT inviter_id::int AS inviter_id, invited_id::int AS invited_id
       FROM referrals_invitation WHERE invited_id = $1`,
      [idB],
    );
    expect(bAfterRefund.rows).toEqual([
      { inviter_id: idA, invited_id: idB },
    ]);

    const dOrder = await seedOrder(invitedD, "962504", 425);
    const dSettled = await sendUpdate(invitedD, {
      kind: "callback",
      text: `pay:deposit:${dOrder.reference}`,
    });
    expect(dSettled.status).toBe(200);
    expect(dSettled.body).toMatchObject({ view: "order_detail" });
    const dCutoff = await client.query(
      "SELECT first_deposit_settled_at FROM access_customer WHERE id = $1",
      [idD],
    );
    expect(dCutoff.rows[0].first_deposit_settled_at).not.toBeNull();
    await client.query(
      `UPDATE orders_order SET state = 'awaiting_deposit' WHERE id = $1`,
      [dOrder.orderId],
    );
    await client.query(
      `UPDATE payments_paymentobligation SET status = 'refunded'
       WHERE quote_id = $1 AND kind = 'deposit'`,
      [dOrder.quoteId],
    );
    const lateForD = await sendUpdate(invitedD, {
      kind: "message",
      text: `/start ${tokenA}`,
    });
    expect(lateForD.status).toBe(200);
    const dInvitations = await client.query(
      `SELECT count(*)::int AS count FROM referrals_invitation
       WHERE invited_id = $1`,
      [idD],
    );
    expect(dInvitations.rows).toEqual([{ count: 0 }]);

    const raceOrder = await seedOrder(raceCustomer, "962505", 100);
    const racePayload = await startApprovedDeposit(
      raceCustomer,
      raceOrder.reference,
    );
    const [attributeResult, settleResult] = await Promise.all([
      sendUpdate(raceCustomer, {
        kind: "message",
        text: `/start ${tokenA}`,
      }),
      sendUpdate(raceCustomer, {
        kind: "successful_payment",
        currency: "XTR",
        total_amount: 325,
        invoice_payload: racePayload,
        telegram_payment_charge_id: "charge-962505",
        provider_payment_charge_id: "provider-962505",
      }),
    ]);
    expect(attributeResult.status).toBe(200);
    expect(settleResult.status).toBe(200);
    expect(settleResult.body).toMatchObject({ view: "order_detail" });

    const raceCutoff = await client.query(
      "SELECT first_deposit_settled_at FROM access_customer WHERE id = $1",
      [idRace],
    );
    expect(raceCutoff.rows[0].first_deposit_settled_at).not.toBeNull();
    const raceInvitations = await client.query(
      `SELECT inviter_id::int AS inviter_id, invited_id::int AS invited_id
       FROM referrals_invitation WHERE invited_id = $1`,
      [idRace],
    );
    expect(raceInvitations.rows.length).toBeLessThanOrEqual(1);
    for (const row of raceInvitations.rows) {
      expect(row).toEqual({ inviter_id: idA, invited_id: idRace });
    }
    const raceOrderState = await client.query(
      "SELECT state FROM orders_order WHERE id = $1",
      [raceOrder.orderId],
    );
    expect(raceOrderState.rows).toEqual([{ state: "awaiting_review" }]);
  } finally {
    await client.end();
  }
}, 30_000);
