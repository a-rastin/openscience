import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Checkout and pre-checkout approval leave attribution open until the first Deposit settles and closes eligibility on another Order", async () => {
  const state = readHarnessState();
  const inviterA = "972601";
  const invitedB = "972602";
  const inviterC = "972603";
  const cutoffD = "972604";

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

  try {
    const everyone = [inviterA, invitedB, inviterC, cutoffD];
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
    const idB = await idFor(invitedB);
    const idC = await idFor(inviterC);
    const idD = await idFor(cutoffD);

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
    const tokenC = await tokenFor(inviterC);

    const seedOrder = async (customerId: number, reference: string) => {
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
      return {
        customerId,
        reference,
        orderId: order.rows[0].id as number,
        quoteId: quote.rows[0].id as number,
      };
    };

    const startAndApproveDeposit = async (
      sender: string,
      reference: string,
      queryId: string,
    ) => {
      const started = await sendUpdate(sender, {
        kind: "callback",
        text: `pay:deposit:${reference}`,
      });
      expect(started.status).toBe(200);
      const payload = started.body.invoice.payload as string;
      const approved = await sendUpdate(sender, {
        kind: "pre_checkout_query",
        id: queryId,
        currency: "XTR",
        total_amount: 425,
        invoice_payload: payload,
      });
      expect(approved.status).toBe(200);
      expect(approved.body).toEqual({ ok: true });
      return payload;
    };

    const settleDeposit = async (
      sender: string,
      payload: string,
      chargeId: string,
    ) => {
      const settled = await sendUpdate(sender, {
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

    const cutoffFor = async (customerId: number) => {
      const result = await client.query(
        "SELECT first_deposit_settled_at FROM access_customer WHERE id = $1",
        [customerId],
      );
      return result.rows[0].first_deposit_settled_at as Date | null;
    };
    const invitationsFor = async (invitedId: number) => {
      const result = await client.query(
        `SELECT inviter_id::int AS inviter_id, invited_id::int AS invited_id
         FROM referrals_invitation WHERE invited_id = $1`,
        [invitedId],
      );
      return result.rows;
    };

    const orderB = await seedOrder(idB, "opaque-order-972602-first");
    const payloadB = await startAndApproveDeposit(
      invitedB,
      orderB.reference,
      "pre-972602",
    );
    expect(await cutoffFor(idB)).toBeNull();
    expect(await invitationsFor(idB)).toEqual([]);

    const enteredB = await sendUpdate(invitedB, {
      kind: "message",
      text: `/start ${tokenA}`,
    });
    expect(enteredB.status).toBe(200);
    expect(enteredB.body).toMatchObject({ view: "menu" });
    expect(await invitationsFor(idB)).toEqual([
      { inviter_id: idA, invited_id: idB },
    ]);
    expect(await cutoffFor(idB)).toBeNull();

    await settleDeposit(invitedB, payloadB, "charge-972602");
    expect(await cutoffFor(idB)).not.toBeNull();
    expect(await invitationsFor(idB)).toEqual([
      { inviter_id: idA, invited_id: idB },
    ]);

    const orderDFirst = await seedOrder(idD, "opaque-order-972604-first");
    const payloadD = await startAndApproveDeposit(
      cutoffD,
      orderDFirst.reference,
      "pre-972604-first",
    );
    expect(await cutoffFor(idD)).toBeNull();
    await settleDeposit(cutoffD, payloadD, "charge-972604-first");
    expect(await cutoffFor(idD)).not.toBeNull();

    const orderDSecond = await seedOrder(idD, "opaque-order-972604-second");
    await startAndApproveDeposit(
      cutoffD,
      orderDSecond.reference,
      "pre-972604-second",
    );
    expect(await cutoffFor(idD)).not.toBeNull();

    const lateD = await sendUpdate(cutoffD, {
      kind: "message",
      text: `/start ${tokenC}`,
    });
    expect(lateD.status).toBe(200);
    expect(lateD.body).toMatchObject({ view: "menu" });
    expect(await invitationsFor(idD)).toEqual([]);

    const statisticsC = await sendUpdate(inviterC, {
      kind: "callback",
      text: "view:statistics",
    });
    expect(statisticsC.status).toBe(200);
    expect(statisticsC.body).toMatchObject({
      invited_customer_count: 0,
      rewards: 0,
    });

    const totals = await client.query(
      `SELECT (SELECT count(*)::int FROM referrals_invitation
               WHERE invited_id = $1) AS for_d,
              (SELECT count(*)::int FROM referrals_invitation
               WHERE inviter_id = ANY($2::int[])) AS accepted_invitations`,
      [idD, [idA, idC]],
    );
    expect(totals.rows).toEqual([{ for_d: 0, accepted_invitations: 1 }]);
  } finally {
    await client.end();
  }
}, 30_000);
