import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Racing both selection buttons commits exactly one displayed option and its matching obligations", async () => {
  const state = readHarnessState();
  const senderId = "930558";
  const displayName = "مشتری 930558";
  const orderReference = "opaque-order-930558-buttons";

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
    body: Record<string, unknown>,
    retryKey?: string,
  ) => {
    const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${state.botApiToken}`,
        "Content-Type": "application/json",
        "X-Telegram-Sender-Id": senderId,
        ...(retryKey ? { "Idempotency-Key": retryKey } : {}),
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
        "پروپوزال همزمان",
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

    const requests = await Promise.all([
      sendUpdate(
        { text: `select:${offerReference}:standard` },
        "retry-930558-standard",
      ),
      sendUpdate({ text: `select:${offerReference}:rush` }, "retry-930558-rush"),
    ]);
    const statuses = requests.map((result) => result.status).sort();
    expect(statuses).toEqual([200, 409]);
    const success = requests.find((result) => result.status === 200);
    const rejected = requests.find((result) => result.status === 409);
    expect(rejected?.body).toMatchObject({ reason: "price_offer_unavailable" });

    const quote = success?.body.quote as {
      option: string;
      total: number;
      duration: number;
      deposit: number;
      final_payment: number;
    };
    const expected =
      quote.option === "standard"
        ? { total: 700, duration: 7 }
        : { total: 850, duration: 3 };
    expect(quote).toMatchObject(expected);
    expect(quote.deposit).toBe(Math.ceil(quote.total / 2));
    expect(quote.final_payment).toBe(quote.total - quote.deposit);

    const storedQuotes = await client.query(
      "SELECT option, total, duration FROM quotes_quote WHERE order_id = $1",
      [orderId],
    );
    expect(storedQuotes.rows).toEqual([
      {
        option: quote.option,
        total: quote.total,
        duration: quote.duration,
      },
    ]);

    const storedObligations = await client.query(
      `SELECT o.kind, o.amount
       FROM payments_paymentobligation o
       JOIN quotes_quote q ON q.id = o.quote_id
       WHERE q.order_id = $1
       ORDER BY o.kind`,
      [orderId],
    );
    expect(storedObligations.rows).toEqual([
      { kind: "deposit", amount: quote.deposit },
      { kind: "final_payment", amount: quote.final_payment },
    ]);

    const offers = await client.query(
      "SELECT count(*)::int AS count FROM quotes_priceoffer WHERE order_id = $1",
      [orderId],
    );
    expect(offers.rows[0].count).toBe(1);
    const order = await client.query(
      "SELECT state FROM orders_order WHERE id = $1",
      [orderId],
    );
    expect(order.rows[0].state).toBe("awaiting_deposit");
  } finally {
    await client.end();
  }
});
