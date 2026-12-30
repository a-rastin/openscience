import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Selection retries replay the original Quote while conflicting keys and distinct keys create no second Quote", async () => {
  const state = readHarnessState();
  const senderId = "930555";
  const displayName = "مشتری 930555";
  const orderReference = "opaque-order-930555-retry";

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
        "پروپوزال تکرار",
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

    const retryKey = "retry-930555-rush";
    const selected = await sendUpdate(
      { text: `select:${offerReference}:rush` },
      retryKey,
    );
    expect(selected.status).toBe(200);
    expect(selected.body.quote).toMatchObject({
      option: "rush",
      total: 850,
      duration: 3,
    });

    const replayed = await sendUpdate(
      { text: `select:${offerReference}:rush` },
      retryKey,
    );
    expect(replayed.status).toBe(200);
    expect(replayed.body).toEqual(selected.body);

    const conflicting = await sendUpdate(
      { text: `select:${offerReference}:standard` },
      retryKey,
    );
    expect(conflicting.status).toBe(409);
    expect(conflicting.body).toMatchObject({
      reason: "retry_key_conflict",
    });

    const distinct = await sendUpdate(
      { text: `select:${offerReference}:standard` },
      "retry-930555-standard",
    );
    expect(distinct.status).toBe(409);
    expect(distinct.body).toMatchObject({
      reason: "price_offer_unavailable",
    });

    const snapshots = await client.query(
      `SELECT q.option, q.total, q.duration
       FROM quotes_quote q WHERE q.order_id = $1`,
      [orderId],
    );
    expect(snapshots.rows).toEqual([
      { option: "rush", total: 850, duration: 3 },
    ]);
    const obligations = await client.query(
      `SELECT o.kind, o.amount
       FROM payments_paymentobligation o
       JOIN quotes_quote q ON q.id = o.quote_id
       WHERE q.order_id = $1 ORDER BY o.kind`,
      [orderId],
    );
    expect(obligations.rows).toEqual([
      { kind: "deposit", amount: 425 },
      { kind: "final_payment", amount: 425 },
    ]);
  } finally {
    await client.end();
  }
});
