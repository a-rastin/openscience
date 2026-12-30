import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("A stale selection keeps the Order awaiting selection and replays its replacement retry", async () => {
  const state = readHarnessState();
  const senderId = "930542";
  const displayName = "مشتری 930542";
  const orderReference = "opaque-order-930542-stale";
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
    body: Record<string, unknown>,
    headers: Record<string, string> = {},
  ) => {
    const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${state.botApiToken}`,
        "Content-Type": "application/json",
        "X-Telegram-Sender-Id": senderId,
        ...headers,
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

  const rateValues = (base: number, surcharge: number, std: number, rush: number) => [
    base,
    surcharge,
    std,
    rush,
  ];
  const setRate = async (values: number[]) => {
    const updated = await client.query(
      `UPDATE catalog_rate r
       SET base_price = $1, rush_surcharge = $2,
           standard_days = $3, rush_days = $4
       FROM catalog_offering o, catalog_degree d
       WHERE r.offering_id = o.id AND r.degree_id = d.id
         AND o.key = 'thesis_proposal' AND d.key = 'masters'`,
      values,
    );
    expect(updated.rowCount).toBe(1);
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

    await setRate(rateValues(700, 150, 7, 3));
    const inserted = await client.query(
      `INSERT INTO orders_order
         (customer_id, reference, title, researcher_name, offering, state, intake_completed, degree_id)
       VALUES ($1, $2, $3, $4, 'thesis_proposal', 'intake', TRUE, $5)
       RETURNING id::int AS id`,
      [
        customerId,
        orderReference,
        "پروپوزال تغییر قیمت",
        "پژوهشگر",
        mastersDegreeId,
      ],
    );
    const orderId = inserted.rows[0].id as number;

    const presented = await sendUpdate({
      text: `price_offer:${orderReference}`,
    });
    expect(presented.status).toBe(200);
    const originalReference = presented.body.price_offer.reference as string;

    const financialCounts = async () => {
      const counts: Record<string, number> = {};
      const tables = await client.query(
        `SELECT tablename FROM pg_tables
         WHERE schemaname = 'public'
           AND ((tablename ILIKE '%quote%' AND tablename NOT ILIKE '%priceoffer%')
             OR tablename ILIKE '%obligation%')`,
      );
      for (const row of tables.rows) {
        const count = await client.query(
          `SELECT count(*)::int AS count FROM "${row.tablename}"`,
        );
        counts[row.tablename] = count.rows[0].count;
      }
      const outbox = await client.query(
        "SELECT count(*)::int AS count FROM outbox_outboxwork",
      );
      counts.outbox_outboxwork = outbox.rows[0].count;
      return counts;
    };
    const countsBefore = await financialCounts();

    await setRate(rateValues(710, 160, 7, 3));

    const staleRequest = {
      text: `select:${originalReference}:standard`,
    };
    const retryHeaders = { "Idempotency-Key": "retry-930542-stale" };
    const stale = await sendUpdate(staleRequest, retryHeaders);
    expect(stale.status).toBe(200);
    expect(stale.body).toMatchObject({
      view: "price_offer",
      message: expect.stringMatching(persian),
      price_offer: {
        order_reference: orderReference,
        standard: { total: 710, days: 7 },
        rush: { total: 870, days: 3 },
      },
    });
    const replacementReference = stale.body.price_offer.reference as string;
    expect(replacementReference).not.toBe(originalReference);

    const orderState = await client.query(
      "SELECT state FROM orders_order WHERE id = $1",
      [orderId],
    );
    expect(orderState.rows[0].state).toBe("awaiting_selection");
    expect(await financialCounts()).toEqual(countsBefore);

    const replayed = await sendUpdate(staleRequest, retryHeaders);
    expect(replayed.status).toBe(200);
    expect(replayed.body).toEqual(stale.body);
    const afterReplay = await client.query(
      `SELECT reference FROM quotes_priceoffer
       WHERE order_id = $1 ORDER BY id`,
      [orderId],
    );
    expect(afterReplay.rows.map((row) => row.reference)).toEqual([
      originalReference,
      replacementReference,
    ]);

    const oldRush = await sendUpdate(
      { text: `select:${originalReference}:rush` },
      { "Idempotency-Key": "retry-930542-rush" },
    );
    expect(oldRush.status).toBe(200);
    expect(oldRush.body).toMatchObject({
      view: "price_offer",
      price_offer: {
        order_reference: orderReference,
        standard: { total: 710, days: 7 },
        rush: { total: 870, days: 3 },
      },
    });
    expect(oldRush.body.price_offer.reference).not.toBe(
      replacementReference,
    );
    expect(await financialCounts()).toEqual(countsBefore);
    const replayAgain = await sendUpdate(staleRequest, retryHeaders);
    expect(replayAgain.body).toEqual(stale.body);
  } finally {
    await setRate(rateValues(700, 150, 7, 3)).catch(() => {});
    await client.end();
  }
});
