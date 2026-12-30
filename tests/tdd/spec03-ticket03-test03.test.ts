import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Persisted Price Offer reference survives restart with Persian buttons and no Quote obligations", async () => {
  const state = readHarnessState();
  const senderId = "930521";
  const otherSenderId = "930522";
  const displayName = "مشتری 930521";
  const orderReference = "opaque-order-930521-offer";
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
      memberships: {
        [senderId]: { status: "member" },
        [otherSenderId]: { status: "member" },
      },
    });
    expect(
      (
        await sendUpdate(senderId, {
          kind: "message",
          text: "/start",
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await sendUpdate(otherSenderId, {
          kind: "message",
          text: "/start",
        })
      ).status,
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
        "پروپوزال پایدار",
        "پژوهشگر",
        mastersDegreeId,
      ],
    );
    const orderId = inserted.rows[0].id as number;

    const presented = await sendUpdate(senderId, {
      text: `price_offer:${orderReference}`,
      standard_total: 1,
      rush_total: 2,
      standard_days: 99,
      rush_days: 98,
    });
    expect(presented.status).toBe(200);
    expect(presented.body.price_offer).toMatchObject({
      order_reference: orderReference,
      standard: { total: 700, days: 7 },
      rush: { total: 850, days: 3 },
    });
    const reference = presented.body.price_offer.reference as string;
    expect(reference).toEqual(expect.any(String));
    expect(reference.length).toBeGreaterThan(12);
    expect(reference).not.toContain(orderReference);

    expect(presented.body.buttons).toHaveLength(2);
    const [standardButton, rushButton] = presented.body.buttons as Array<{
      text: string;
      action: string;
    }>;
    expect(standardButton.text).toMatch(persian);
    expect(rushButton.text).toMatch(persian);
    expect(standardButton.text).toContain("عادی");
    expect(rushButton.text).toContain("فوری");
    expect(standardButton.action).toBe(`select:${reference}:standard`);
    expect(rushButton.action).toBe(`select:${reference}:rush`);
    for (const button of [standardButton, rushButton]) {
      expect(Buffer.byteLength(button.action, "utf8")).toBeLessThanOrEqual(64);
    }
    expect(presented.body.message).toContain("700");
    expect(presented.body.message).toContain("850");
    expect(presented.body.message).toContain("7");
    expect(presented.body.message).toContain("3");

    const stored = await client.query(
      `SELECT reference, standard_total, standard_days, rush_total, rush_days
       FROM quotes_priceoffer WHERE order_id = $1`,
      [orderId],
    );
    expect(stored.rows).toEqual([
      {
        reference,
        standard_total: 700,
        standard_days: 7,
        rush_total: 850,
        rush_days: 3,
      },
    ]);
    const stateRow = await client.query(
      "SELECT state FROM orders_order WHERE id = $1",
      [orderId],
    );
    expect(stateRow.rows[0].state).toBe("awaiting_selection");

    const quoteTables = await client.query(
      `SELECT tablename FROM pg_tables
       WHERE schemaname = 'public'
         AND (tablename ILIKE '%quote%' AND tablename NOT ILIKE '%priceoffer%')`,
    );
    for (const table of quoteTables.rows) {
      const count = await client.query(
        `SELECT count(*)::int AS count FROM "${table.tablename}"`,
      );
      expect(count.rows[0].count).toBe(0);
    }
    const obligationTables = await client.query(
      `SELECT tablename FROM pg_tables
       WHERE schemaname = 'public' AND tablename ILIKE '%obligation%'`,
    );
    for (const table of obligationTables.rows) {
      const count = await client.query(
        `SELECT count(*)::int AS count FROM "${table.tablename}"`,
      );
      expect(count.rows[0].count).toBe(0);
    }
    const outbox = await client.query(
      "SELECT count(*)::int AS count FROM outbox_outboxwork",
    );
    expect(outbox.rows[0].count).toBe(0);

    const restarted = await fetch(
      `${state.telegramApiBaseUrl}/__control/restart-server`,
      { method: "POST" },
    );
    expect(restarted.status).toBe(200);
    const resolved = await sendUpdate(senderId, {
      text: `view:price_offer:${reference}`,
    });
    expect(resolved.status).toBe(200);
    expect(resolved.body).toEqual(presented.body);
    const afterRestart = await client.query(
      "SELECT state FROM orders_order WHERE id = $1",
      [orderId],
    );
    expect(afterRestart.rows[0].state).toBe("awaiting_selection");

    const foreign = await sendUpdate(otherSenderId, {
      text: `view:price_offer:${reference}`,
    });
    const unknown = await sendUpdate(otherSenderId, {
      text: "view:price_offer:opaque-unknown-offer",
    });
    expect(foreign.status).toBe(404);
    expect(unknown.status).toBe(404);
    expect(foreign.body).toEqual(unknown.body);
    for (const hidden of [reference, "700", "850", "استار"]) {
      expect(JSON.stringify(foreign.body)).not.toContain(hidden);
    }
  } finally {
    await client.end();
  }
});
