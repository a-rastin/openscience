import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Repricing and restart leave a selected Quote and its obligations unchanged when the Order reopens", async () => {
  const state = readHarnessState();
  const senderId = "930553";
  const displayName = "مشتری 930553";
  const orderReference = "opaque-order-930553-reprice";

  const control = async (method: string, body?: unknown) => {
    const response = await fetch(`${state.telegramApiBaseUrl}/__control`, {
      method,
      headers: body === undefined ? undefined : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    expect(response.status).toBe(200);
    return response.json();
  };

  const sendUpdate = async (body: Record<string, unknown>) => {
    const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${state.botApiToken}`,
        "Content-Type": "application/json",
        "X-Telegram-Sender-Id": senderId,
      },
      body: JSON.stringify({
        display_name: displayName,
        chat_type: "private",
        kind: "callback",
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

  const setRate = async (
    base: number,
    surcharge: number,
    standardDays: number,
    rushDays: number,
  ) => {
    await client.query(
      `UPDATE catalog_rate r
       SET base_price = $1, rush_surcharge = $2,
           standard_days = $3, rush_days = $4
       FROM catalog_offering o, catalog_degree d
       WHERE r.offering_id = o.id AND r.degree_id = d.id
         AND o.key = 'thesis_proposal' AND d.key = 'masters'`,
      [base, surcharge, standardDays, rushDays],
    );
  };

  try {
    await control("PUT", {
      memberships: { [senderId]: { status: "member" } },
    });
    expect(
      (await sendUpdate({ kind: "message", text: "/start" })).status,
    ).toBe(200);
    const customer = await client.query(
      "SELECT id::int AS id FROM access_customer WHERE telegram_id = $1",
      [senderId],
    );
    const customerId = customer.rows[0].id as number;
    const degrees = await client.query(
      "SELECT id::int AS id FROM catalog_degree WHERE key = $1",
      ["masters"],
    );
    const mastersDegreeId = degrees.rows[0].id as number;
    const inserted = await client.query(
      `INSERT INTO orders_order
         (customer_id, reference, title, researcher_name, offering, state, intake_completed, degree_id)
       VALUES ($1, $2, $3, $4, 'thesis_proposal', 'intake', TRUE, $5)
       RETURNING id::int AS id`,
      [
        customerId,
        orderReference,
        "پروپوزال ثابت",
        "پژوهشگر",
        mastersDegreeId,
      ],
    );
    const orderId = inserted.rows[0].id as number;

    await setRate(700, 150, 7, 3);
    const presented = await sendUpdate({
      text: `price_offer:${orderReference}`,
    });
    expect(presented.status).toBe(200);
    const offerReference = presented.body.price_offer.reference as string;
    const selected = await sendUpdate({
      text: `select:${offerReference}:rush`,
    });
    expect(selected.status).toBe(200);

    const snapshot = async () => {
      const quote = await client.query(
        `SELECT option, total, duration FROM quotes_quote
         WHERE order_id = $1`,
        [orderId],
      );
      const obligations = await client.query(
        `SELECT o.kind, o.amount, o.status
         FROM payments_paymentobligation o
         JOIN quotes_quote q ON q.id = o.quote_id
         WHERE q.order_id = $1
         ORDER BY o.kind`,
        [orderId],
      );
      return { quote: quote.rows, obligations: obligations.rows };
    };
    const original = await snapshot();

    await setRate(990, 300, 12, 5);
    const restarted = await fetch(
      `${state.telegramApiBaseUrl}/__control/restart-server`,
      { method: "POST" },
    );
    expect(restarted.status).toBe(200);

    const reopened = await sendUpdate({ text: `order:${orderReference}` });
    expect(reopened.status).toBe(200);
    expect(reopened.body).toMatchObject({
      view: "order_detail",
      order: { reference: orderReference },
    });
    expect(reopened.body.message).toContain("در انتظار پیش‌پرداخت");
    expect(reopened.body.message).toContain("پرداخت‌نشده");
    expect(await snapshot()).toEqual(original);

    const reselected = await sendUpdate({
      text: `select:${offerReference}:rush`,
    });
    expect(reselected.status).toBe(409);
    expect(reselected.body).toMatchObject({
      reason: "price_offer_unavailable",
    });
    expect(await snapshot()).toEqual(original);

    const order = await client.query(
      "SELECT state, intake_completed FROM orders_order WHERE id = $1",
      [orderId],
    );
    expect(order.rows).toEqual([
      { state: "awaiting_deposit", intake_completed: true },
    ]);
  } finally {
    await setRate(700, 150, 7, 3).catch(() => {});
    await client.end();
  }
});
