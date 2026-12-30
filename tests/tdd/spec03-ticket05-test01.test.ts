import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Selecting Rush fixes the Quote and creates separate unpaid Deposit and Final Payment obligations", async () => {
  const state = readHarnessState();
  const senderId = "930551";
  const displayName = "مشتری 930551";
  const orderReference = "opaque-order-930551-rush";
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
        "پروپوزال فوری",
        "پژوهشگر",
        mastersDegreeId,
      ],
    );
    const orderId = inserted.rows[0].id as number;

    const presented = await sendUpdate({
      text: `price_offer:${orderReference}`,
    });
    expect(presented.status).toBe(200);
    const offerReference = presented.body.price_offer.reference as string;

    const selected = await sendUpdate({
      text: `select:${offerReference}:rush`,
    });
    expect(selected.status).toBe(200);
    expect(selected.body).toMatchObject({
      view: "quote",
      message: expect.stringMatching(persian),
      quote: {
        order_reference: orderReference,
        option: "rush",
        total: 850,
        duration: 3,
        deposit: 425,
        final_payment: 425,
      },
    });
    expect(selected.body.message).toContain("فوری");
    expect(selected.body.message).toContain("850");
    expect(selected.body.message).toContain("3");
    expect(selected.body.buttons).toBeUndefined();

    const quoteRows = await client.query(
      `SELECT option, total, duration
       FROM quotes_quote WHERE order_id = $1`,
      [orderId],
    );
    expect(quoteRows.rows).toEqual([
      { option: "rush", total: 850, duration: 3 },
    ]);

    const obligations = await client.query(
      `SELECT o.kind, o.amount, o.status
       FROM payments_paymentobligation o
       JOIN quotes_quote q ON q.id = o.quote_id
       WHERE q.order_id = $1
       ORDER BY o.kind`,
      [orderId],
    );
    expect(obligations.rows).toEqual([
      { kind: "deposit", amount: 425, status: "unpaid" },
      { kind: "final_payment", amount: 425, status: "unpaid" },
    ]);

    const order = await client.query(
      `SELECT state, intake_completed, accepted_at, due_at
       FROM orders_order WHERE id = $1`,
      [orderId],
    );
    expect(order.rows).toEqual([
      {
        state: "awaiting_deposit",
        intake_completed: true,
        accepted_at: null,
        due_at: null,
      },
    ]);
  } finally {
    await client.end();
  }
});
