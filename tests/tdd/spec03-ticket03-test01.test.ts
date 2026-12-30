import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("A member presents a Price Offer only for their own completed intake while incomplete and foreign Orders stay protected", async () => {
  const state = readHarnessState();
  const senderId = "930501";
  const displayName = "مشتری 930501";
  const otherSenderId = "930502";
  const completeReference = "opaque-order-930501-complete";
  const incompleteReference = "opaque-order-930501-incomplete";
  const foreignReference = "opaque-order-930502-complete";
  const unknownReference = "opaque-order-930501-unknown";
  const persian = /[\u0600-\u06FF]/;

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
        display_name: displayName,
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
      memberships: {
        [senderId]: { status: "member" },
        [otherSenderId]: { status: "member" },
      },
    });
    expect(
      (await sendUpdate(senderId, { kind: "message", text: "/start" })).status,
    ).toBe(200);
    expect(
      (await sendUpdate(otherSenderId, { kind: "message", text: "/start" }))
        .status,
    ).toBe(200);

    const customers = await client.query(
      "SELECT id::int AS id, telegram_id FROM access_customer WHERE telegram_id = ANY($1)",
      [[senderId, otherSenderId]],
    );
    const customerByTelegram = Object.fromEntries(
      customers.rows.map((row) => [row.telegram_id, row.id]),
    );
    const customerId = customerByTelegram[senderId] as number;
    const otherCustomerId = customerByTelegram[otherSenderId] as number;
    const degrees = await client.query(
      "SELECT id::int AS id FROM catalog_degree WHERE key = $1",
      ["masters"],
    );
    const mastersDegreeId = degrees.rows[0].id as number;

    const inserted = await client.query(
      `INSERT INTO orders_order
         (customer_id, reference, title, researcher_name, offering, state, intake_completed, degree_id)
       VALUES
         ($1, $2, $3, $4, 'thesis_proposal', 'intake', TRUE, $5),
         ($1, $6, $7, $4, 'proposal_editing', 'intake', FALSE, NULL),
         ($8, $9, $10, $4, 'thesis_proposal', 'intake', TRUE, $5)
       RETURNING id::int AS id, reference`,
      [
        customerId,
        completeReference,
        "پروپوزال کامل",
        "پژوهشگر",
        mastersDegreeId,
        incompleteReference,
        "پروپوزال ناقص",
        otherCustomerId,
        foreignReference,
        "پروپوزال مشتری دیگر",
      ],
    );
    const orderIds = Object.fromEntries(
      inserted.rows.map((row) => [row.reference, row.id]),
    );

    const offered = await sendUpdate(senderId, {
      kind: "callback",
      text: `price_offer:${completeReference}`,
    });
    expect(offered.status).toBe(200);
    expect(offered.body).toMatchObject({
      view: "price_offer",
      message: expect.stringMatching(persian),
      price_offer: {
        order_reference: completeReference,
        reference: expect.any(String),
      },
    });

    const incomplete = await sendUpdate(senderId, {
      kind: "callback",
      text: `price_offer:${incompleteReference}`,
      completed: true,
      intake_complete: true,
      state: "awaiting_selection",
    });
    expect(incomplete.status).toBe(409);
    expect(incomplete.body).toMatchObject({
      reason: "intake_incomplete",
      action: "open_order_detail",
    });
    expect(incomplete.body).not.toHaveProperty("price_offer");
    expect(JSON.stringify(incomplete.body)).not.toContain("استار");
    expect(JSON.stringify(incomplete.body)).not.toContain("800");
    expect(JSON.stringify(incomplete.body)).not.toContain("950");

    const foreign = await sendUpdate(senderId, {
      kind: "callback",
      text: `price_offer:${foreignReference}`,
    });
    const unknown = await sendUpdate(senderId, {
      kind: "callback",
      text: `price_offer:${unknownReference}`,
    });
    expect(foreign.status).toBe(404);
    expect(unknown.status).toBe(404);
    expect(foreign.body).toEqual(unknown.body);
    expect(foreign.body).toEqual({
      reason: expect.any(String),
      action: expect.any(String),
    });
    for (const hidden of [
      foreignReference,
      "پروپوزال مشتری دیگر",
      "700",
      "850",
      "استار",
    ]) {
      expect(JSON.stringify(foreign.body)).not.toContain(hidden);
    }

    const group = await sendUpdate(senderId, {
      kind: "callback",
      chat_type: "group",
      text: `price_offer:${completeReference}`,
    });
    expect(group.status).toBe(403);
    expect(group.body).toMatchObject({ reason: "private_chat_required" });

    const orderState = await client.query(
      "SELECT state, intake_completed FROM orders_order WHERE id = $1",
      [orderIds[incompleteReference]],
    );
    expect(orderState.rows[0]).toEqual({
      state: "intake",
      intake_completed: false,
    });

    const offers = await client.query(
      `SELECT DISTINCT order_id::int AS order_id
       FROM quotes_priceoffer
       WHERE order_id = ANY($1)
       ORDER BY order_id`,
      [Object.values(orderIds)],
    );
    expect(offers.rows.map((row) => row.order_id)).toEqual([
      orderIds[completeReference],
    ]);
  } finally {
    await client.end();
  }
});
