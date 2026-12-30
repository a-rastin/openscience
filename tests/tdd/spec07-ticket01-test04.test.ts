import { readFileSync } from "node:fs";
import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Statistics show invited Customers and earned Stars from Referrals after spending while isolating other Customers and logs", async () => {
  const state = readHarnessState();
  const persian = /[\u0600-\u06FF]/;
  const inviterA = "970401";
  const inviterB = "970402";
  const invitedC = "970403";
  const invitedD = "970404";
  const hiddenOrderTitle = "پروپوزال-محرمانه-970401";
  const hiddenResearcher = "پژوهشگر-محرمانه-970401";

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

  const openView = (sender: string, view: string) =>
    sendUpdate(sender, { kind: "callback", text: `view:${view}` });

  await control("PUT", {
    memberships: Object.fromEntries(
      [inviterA, inviterB, invitedC, invitedD].map((sender) => [
        sender,
        { status: "member" },
      ]),
    ),
  });
  for (const sender of [inviterA, inviterB, invitedC, invitedD]) {
    expect(
      (await sendUpdate(sender, { kind: "message", text: "/start" })).status,
    ).toBe(200);
  }

  const client = new pg.Client({
    host: state.database.host,
    port: state.database.port,
    database: state.database.name,
    user: state.database.user,
    password: state.database.password,
  });
  await client.connect();
  try {
    const customerIdFor = async (sender: string) => {
      const result = await client.query(
        "SELECT id::int AS id FROM access_customer WHERE telegram_id = $1",
        [sender],
      );
      return result.rows[0].id as number;
    };
    const idA = await customerIdFor(inviterA);
    const idB = await customerIdFor(inviterB);
    const idC = await customerIdFor(invitedC);
    const idD = await customerIdFor(invitedD);

    const invitationLink = async (sender: string) => {
      const response = await openView(sender, "invitations");
      expect(response.status).toBe(200);
      const url = new URL(response.body.link as string);
      expect(url.pathname).toBe(`/${state.telegramBotUsername}`);
      const token = url.searchParams.get("start") as string;
      expect(token).toMatch(/^[A-Za-z0-9_-]{16,}$/);
      return token;
    };
    const tokenA = await invitationLink(inviterA);
    const tokenB = await invitationLink(inviterB);

    await client.query(
      `INSERT INTO referrals_invitation (inviter_id, invited_id, created_at)
       VALUES ($1, $3, NOW()), ($2, $4, NOW())`,
      [idA, idB, idC, idD],
    );
    const createOrder = async (customerId: number, reference: string) => {
      const order = await client.query(
        `INSERT INTO orders_order
           (customer_id, reference, title, researcher_name, offering, state,
            intake_completed)
         VALUES ($1, $2, $3, $4, 'thesis_proposal', 'awaiting_review', TRUE)
         RETURNING id::int AS id`,
        [customerId, reference, hiddenOrderTitle, hiddenResearcher],
      );
      return order.rows[0].id as number;
    };
    const createReward = async (
      inviterId: number,
      orderId: number,
      credits: number,
    ) => {
      await client.query(
        `INSERT INTO referrals_reward
           (inviter_id, order_id, credits, created_at)
         VALUES ($1, $2, $3, NOW())`,
        [inviterId, orderId, credits],
      );
    };

    const orderA1 = await createOrder(idC, "hidden-order-a-1");
    const orderA2 = await createOrder(idC, "hidden-order-a-2");
    const orderB1 = await createOrder(idD, "hidden-order-b-1");
    await createReward(idA, orderA1, 100);
    await createReward(idA, orderA2, 100);
    await createReward(idB, orderB1, 100);

    const grant = await client.query(
      `INSERT INTO wallet_walletgrant
         (customer_id, source_reference, amount, offering_scope, created_at)
       VALUES ($1, $2, 200, '[]'::jsonb, '2026-12-01T09:00:00Z')
       RETURNING id::int AS id`,
      [idA, "referral-reward:fixture-970401"],
    );
    await client.query(
      `INSERT INTO wallet_walletledgerentry
         (customer_id, grant_id, amount, created_at)
       VALUES ($1, $2, 200, '2026-12-01T09:00:00Z'),
              ($1, $2, -150, '2026-12-02T09:00:00Z')`,
      [idA, grant.rows[0].id],
    );

    const walletA = await openView(inviterA, "wallet");
    expect(walletA.status).toBe(200);
    expect(walletA.body.balance).toEqual({ available: 50, allocated: 0 });

    const statisticsA = await openView(inviterA, "statistics");
    expect(statisticsA.status).toBe(200);
    expect(statisticsA.body).toMatchObject({
      view: "statistics",
      invited_customer_count: 1,
      rewards: 200,
    });
    expect(statisticsA.body.message).toMatch(persian);
    expect(statisticsA.body.message).toMatch(/200\s*استار/);
    expect(statisticsA.body.message).toContain("1");

    const statisticsB = await openView(inviterB, "statistics");
    expect(statisticsB.status).toBe(200);
    expect(statisticsB.body).toMatchObject({
      view: "statistics",
      invited_customer_count: 1,
      rewards: 100,
    });
    expect(statisticsB.body.message).toMatch(/100\s*استار/);

    const statisticsC = await openView(invitedC, "statistics");
    expect(statisticsC.status).toBe(200);
    expect(statisticsC.body).toMatchObject({
      view: "statistics",
      invited_customer_count: 0,
      rewards: 0,
    });
    expect(statisticsC.body.message).toMatch(/0\s*استار/);

    const invitationsA = await openView(inviterA, "invitations");
    expect(invitationsA.status).toBe(200);
    expect(invitationsA.body.message).toContain(invitationsA.body.link);
    expect(invitationsA.body.link).toContain(tokenA);

    const hidden = [
      hiddenOrderTitle,
      hiddenResearcher,
      "hidden-order-a-1",
      "hidden-order-a-2",
      "hidden-order-b-1",
      `مشتری ${invitedC}`,
      `مشتری ${invitedD}`,
      tokenB,
    ];
    for (const body of [
      statisticsA.body,
      statisticsB.body,
      statisticsC.body,
      invitationsA.body,
    ]) {
      const serialized = JSON.stringify(body);
      for (const value of hidden) {
        expect(serialized).not.toContain(value);
      }
    }

    const entered = await sendUpdate(invitedD, {
      kind: "message",
      text: `/start ${tokenA}`,
    });
    expect(entered.status).toBe(200);
    expect(entered.body).toMatchObject({ view: "menu" });

    const log = readFileSync(state.logFile, "utf8");
    expect(log).not.toContain(tokenA);
    expect(log).not.toContain(tokenB);
  } finally {
    await client.end();
  }
});
