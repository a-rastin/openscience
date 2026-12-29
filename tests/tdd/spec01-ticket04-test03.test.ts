import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

/*
 * Contract for the green step.
 *
 * Response contract:
 * - GET-equivalent callback `view:invitations` returns:
 *   { view: "invitations", message: <Persian>, link: "https://t.me/openscience_bot?start=<token>" }
 *   where `<token>` matches /^[A-Za-z0-9_-]{16,}$/, is stable per Customer and unique per Customer.
 * - Callback `view:statistics` returns:
 *   { view: "statistics", message: <Persian>, invited_customer_count: <int>, rewards: <int> }
 *   where invited_customer_count counts `referrals_invitation` rows for the current inviter and
 *   rewards is the sum of `referrals_reward.credits` for the current inviter (0 when none).
 * - Message `/start <token>` resolves the token through Referrals, stores the invitation, and
 *   returns the normal menu response (`view: "menu"`) for the authenticated sender.
 *
 * PostgreSQL contract (Referrals owning module):
 * - referrals_invitationlink(id bigint PK, customer_id bigint UNIQUE REFERENCES access_customer(id),
 *   token varchar UNIQUE NOT NULL, created_at timestamptz NOT NULL)
 * - referrals_invitation(id bigint PK, inviter_id bigint REFERENCES access_customer(id),
 *   invited_id bigint UNIQUE REFERENCES access_customer(id), created_at timestamptz NOT NULL)
 * - referrals_reward(id bigint PK, inviter_id bigint REFERENCES access_customer(id),
 *   order_id bigint UNIQUE REFERENCES orders_order(id), credits integer NOT NULL CHECK (credits > 0),
 *   created_at timestamptz NOT NULL)
 */

test("Personal invitations and statistics route to Referrals while /start token keeps sender identity", async () => {
  const state = readHarnessState();
  const persian = /[\u0600-\u06FF]/;
  const customers = {
    a: { senderId: "707031", displayName: "مشتری 707031" },
    b: { senderId: "707032", displayName: "مشتری 707032" },
    c: { senderId: "707033", displayName: "مشتری 707033" },
    d: { senderId: "707034", displayName: "مشتری 707034" },
  };

  const control = async (method: string, body?: unknown) => {
    const response = await fetch(`${state.telegramApiBaseUrl}/__control`, {
      method,
      headers: body === undefined ? undefined : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    expect(response.status).toBe(200);
    return response.json();
  };

  const sendUpdate = async (
    customer: { senderId: string; displayName: string },
    body: Record<string, unknown>,
  ) => {
    const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${state.botApiToken}`,
        "Content-Type": "application/json",
        "X-Telegram-Sender-Id": customer.senderId,
      },
      body: JSON.stringify({
        display_name: customer.displayName,
        chat_type: "private",
        ...body,
      }),
    });
    return { status: response.status, body: await response.json() };
  };

  const sendMessage = (customer: { senderId: string; displayName: string }, text: string) =>
    sendUpdate(customer, { kind: "message", text });

  const openView = (customer: { senderId: string; displayName: string }, view: string) =>
    sendUpdate(customer, { kind: "callback", text: `view:${view}` });

  const linkToken = (body: Record<string, unknown>) => {
    expect(body).toMatchObject({
      view: "invitations",
      message: expect.stringMatching(persian),
      link: expect.any(String),
    });
    const link = body.link as string;
    expect(body.message).toContain(link);
    const url = new URL(link);
    expect(url.protocol).toBe("https:");
    expect(url.hostname).toBe("t.me");
    expect(url.pathname).toMatch(/^\/[^/]+$/);
    const token = url.searchParams.get("start");
    expect(token).toMatch(/^[A-Za-z0-9_-]{16,}$/);
    return { link, token: token as string };
  };

  await control("PUT", {
    memberships: Object.fromEntries(
      Object.values(customers).map(({ senderId }) => [senderId, { status: "member" }]),
    ),
  });

  const started = await sendMessage(customers.a, "/start");
  expect(started.status).toBe(200);
  expect(started.body).toMatchObject({
    view: "menu",
    message: expect.stringMatching(persian),
    buttons: expect.any(Array),
  });
  const menuButtons = started.body.buttons as Array<{ text: string; action: string }>;
  expect(menuButtons).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        text: expect.stringMatching(persian),
        action: "view:invitations",
      }),
      expect.objectContaining({
        text: expect.stringMatching(persian),
        action: "view:statistics",
      }),
    ]),
  );

  const invitationsA = await openView(customers.a, "invitations");
  expect(invitationsA.status).toBe(200);
  const { link: linkA, token: tokenA } = linkToken(invitationsA.body);

  const invitationsAAgain = await openView(customers.a, "invitations");
  expect(invitationsAAgain.status).toBe(200);
  const { link: linkAAgain, token: tokenAAgain } = linkToken(invitationsAAgain.body);
  expect(linkAAgain).toBe(linkA);
  expect(tokenAAgain).toBe(tokenA);

  const invitationsB = await openView(customers.b, "invitations");
  expect(invitationsB.status).toBe(200);
  const { token: tokenB } = linkToken(invitationsB.body);
  expect(tokenB).not.toBe(tokenA);

  const enteredByC = await sendMessage(customers.c, `/start ${tokenA}`);
  expect(enteredByC.status).toBe(200);
  expect(enteredByC.body).toMatchObject({
    view: "menu",
    message: expect.stringMatching(persian),
    buttons: expect.any(Array),
  });

  const client = new pg.Client({
    host: state.database.host,
    port: state.database.port,
    database: state.database.name,
    user: state.database.user,
    password: state.database.password,
  });
  await client.connect();
  try {
    const customerRows = await client.query(
      "SELECT id, telegram_id, display_name FROM access_customer WHERE telegram_id = ANY($1::bigint[])",
      [Object.values(customers).map(({ senderId }) => senderId)],
    );
    expect(customerRows.rows).toHaveLength(4);
    const idBySender = new Map(
      customerRows.rows.map((row) => [String(row.telegram_id), row.id as number]),
    );
    const idA = idBySender.get(customers.a.senderId);
    const idB = idBySender.get(customers.b.senderId);
    const idC = idBySender.get(customers.c.senderId);
    const idD = idBySender.get(customers.d.senderId);

    const invitationForC = await client.query(
      "SELECT inviter_id, invited_id FROM referrals_invitation WHERE invited_id = $1",
      [idC],
    );
    expect(invitationForC.rows).toEqual([{ inviter_id: idA, invited_id: idC }]);

    const senderC = await client.query(
      "SELECT telegram_id, display_name FROM access_customer WHERE id = $1",
      [idC],
    );
    expect(senderC.rows).toEqual([
      { telegram_id: customers.c.senderId, display_name: customers.c.displayName },
    ]);

    const invitationsC = await openView(customers.c, "invitations");
    expect(invitationsC.status).toBe(200);
    const { token: tokenC } = linkToken(invitationsC.body);
    expect(tokenC).not.toBe(tokenA);
    expect(tokenC).not.toBe(tokenB);

    const statisticsC = await openView(customers.c, "statistics");
    expect(statisticsC.status).toBe(200);
    expect(statisticsC.body).toMatchObject({
      view: "statistics",
      message: expect.stringMatching(persian),
      invited_customer_count: 0,
      rewards: 0,
    });

    const enteredByD = await sendMessage(customers.d, `/start ${tokenB}`);
    expect(enteredByD.status).toBe(200);
    expect(enteredByD.body).toMatchObject({ view: "menu" });

    const invitationForD = await client.query(
      "SELECT inviter_id, invited_id FROM referrals_invitation WHERE invited_id = $1",
      [idD],
    );
    expect(invitationForD.rows).toEqual([{ inviter_id: idB, invited_id: idD }]);

    const createOrder = async (customerId: number, reference: string) => {
      const inserted = await client.query(
        `INSERT INTO orders_order (customer_id, reference, title, researcher_name)
         VALUES ($1, $2, $3, $4) RETURNING id`,
        [customerId, reference, `عنوان ${reference}`, `پژوهشگر ${reference}`],
      );
      return inserted.rows[0].id as number;
    };
    const createReward = async (inviterId: number, orderId: number, credits: number) => {
      await client.query(
        `INSERT INTO referrals_reward (inviter_id, order_id, credits, created_at)
         VALUES ($1, $2, $3, now())`,
        [inviterId, orderId, credits],
      );
    };

    const orderA1 = await createOrder(idC, "referral-order-a-1");
    const orderA2 = await createOrder(idC, "referral-order-a-2");
    const orderB1 = await createOrder(idD, "referral-order-b-1");
    await createReward(idA, orderA1, 100);
    await createReward(idA, orderA2, 100);
    await createReward(idB, orderB1, 100);

    const statisticsA = await openView(customers.a, "statistics");
    expect(statisticsA.status).toBe(200);
    expect(statisticsA.body).toMatchObject({
      view: "statistics",
      message: expect.stringMatching(persian),
      invited_customer_count: 1,
      rewards: 200,
    });

    const statisticsB = await openView(customers.b, "statistics");
    expect(statisticsB.status).toBe(200);
    expect(statisticsB.body).toMatchObject({
      view: "statistics",
      message: expect.stringMatching(persian),
      invited_customer_count: 1,
      rewards: 100,
    });
  } finally {
    await client.end();
  }
});
