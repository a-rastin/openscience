import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Selecting standard from a replacement offer preserves its 801-Star terms and splits 401 and 400", async () => {
  const state = readHarnessState();
  const senderId = "930552";
  const displayName = "مشتری 930552";
  const orderReference = "opaque-order-930552-standard";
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

  const setMastersProposalRate = async (
    base: number,
    surcharge: number,
    standardDays: number,
    rushDays: number,
  ) => {
    const updated = await client.query(
      `UPDATE catalog_rate r
       SET base_price = $1, rush_surcharge = $2,
           standard_days = $3, rush_days = $4
       FROM catalog_offering o, catalog_degree d
       WHERE r.offering_id = o.id AND r.degree_id = d.id
         AND o.key = 'thesis_proposal' AND d.key = 'masters'`,
      [base, surcharge, standardDays, rushDays],
    );
    expect(updated.rowCount).toBe(1);
  };

  let phdRateId: number | undefined;
  let phdOriginal: Record<string, number> | undefined;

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
        "پروپوزال عادی",
        "پژوهشگر",
        mastersDegreeId,
      ],
    );
    const orderId = inserted.rows[0].id as number;

    await setMastersProposalRate(700, 150, 7, 3);
    const presented = await sendUpdate({
      text: `price_offer:${orderReference}`,
    });
    expect(presented.status).toBe(200);
    const originalReference = presented.body.price_offer.reference as string;

    await setMastersProposalRate(801, 150, 9, 4);
    const stale = await sendUpdate({
      text: `select:${originalReference}:standard`,
    });
    expect(stale.status).toBe(200);
    expect(stale.body.price_offer).toMatchObject({
      standard: { total: 801, days: 9 },
      rush: { total: 951, days: 4 },
    });
    const replacementReference = stale.body.price_offer.reference as string;

    const phd = await client.query(
      `SELECT r.id::int AS id, r.base_price, r.rush_surcharge,
              r.standard_days, r.rush_days, r.version
       FROM catalog_rate r
       JOIN catalog_offering o ON o.id = r.offering_id
       JOIN catalog_degree d ON d.id = r.degree_id
       WHERE o.key = 'thesis_proposal' AND d.key = 'phd'`,
    );
    phdRateId = phd.rows[0].id;
    phdOriginal = {
      base_price: phd.rows[0].base_price,
      rush_surcharge: phd.rows[0].rush_surcharge,
      standard_days: phd.rows[0].standard_days,
      rush_days: phd.rows[0].rush_days,
      version: phd.rows[0].version,
    };
    await client.query(
      "UPDATE catalog_rate SET base_price = 900 WHERE id = $1",
      [phdRateId],
    );

    const selected = await sendUpdate({
      text: `select:${replacementReference}:standard`,
    });
    expect(selected.status).toBe(200);
    expect(selected.body).toMatchObject({
      view: "quote",
      message: expect.stringMatching(persian),
      quote: {
        order_reference: orderReference,
        option: "standard",
        total: 801,
        duration: 9,
        deposit: 401,
        final_payment: 400,
      },
    });
    expect(selected.body.message).toContain("عادی");
    expect(selected.body.message).toContain("801");
    expect(selected.body.message).toContain("9");

    const offers = await client.query(
      `SELECT reference FROM quotes_priceoffer
       WHERE order_id = $1 ORDER BY id`,
      [orderId],
    );
    expect(offers.rows.map((row) => row.reference)).toEqual([
      originalReference,
      replacementReference,
    ]);

    const quotes = await client.query(
      "SELECT option, total, duration FROM quotes_quote WHERE order_id = $1",
      [orderId],
    );
    expect(quotes.rows).toEqual([
      { option: "standard", total: 801, duration: 9 },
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
      { kind: "deposit", amount: 401, status: "unpaid" },
      { kind: "final_payment", amount: 400, status: "unpaid" },
    ]);

    const order = await client.query(
      "SELECT state FROM orders_order WHERE id = $1",
      [orderId],
    );
    expect(order.rows).toEqual([{ state: "awaiting_deposit" }]);
  } finally {
    await setMastersProposalRate(700, 150, 7, 3).catch(() => {});
    if (phdRateId !== undefined && phdOriginal) {
      await client
        .query(
          `UPDATE catalog_rate
           SET base_price = $1, rush_surcharge = $2, standard_days = $3,
               rush_days = $4, version = $5
           WHERE id = $6`,
          [
            phdOriginal.base_price,
            phdOriginal.rush_surcharge,
            phdOriginal.standard_days,
            phdOriginal.rush_days,
            phdOriginal.version,
            phdRateId,
          ],
        )
        .catch(() => {});
    }
    await client.end();
  }
});
