import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("A stale Price Offer button replaces both options with current terms for the same Order", async () => {
  const state = readHarnessState();
  const senderId = "930541";
  const displayName = "مشتری 930541";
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

    const setRate = async (
      basePrice: number,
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
        [basePrice, surcharge, standardDays, rushDays],
      );
      expect(updated.rowCount).toBe(1);
    };

    const cases = [
      {
        name: "standard-total",
        rate: [710, 140, 7, 3] as const,
        current: { standard: { total: 710, days: 7 }, rush: { total: 850, days: 3 } },
      },
      {
        name: "rush-total",
        rate: [700, 160, 7, 3] as const,
        current: { standard: { total: 700, days: 7 }, rush: { total: 860, days: 3 } },
      },
      {
        name: "standard-days",
        rate: [700, 150, 8, 3] as const,
        current: { standard: { total: 700, days: 8 }, rush: { total: 850, days: 3 } },
      },
      {
        name: "rush-days",
        rate: [700, 150, 7, 4] as const,
        current: { standard: { total: 700, days: 7 }, rush: { total: 850, days: 4 } },
      },
    ];

    for (const item of cases) {
      for (const choice of ["standard", "rush"] as const) {
        await setRate(700, 150, 7, 3);
        const orderReference = `opaque-order-930541-${item.name}-${choice}`;
        const inserted = await client.query(
          `INSERT INTO orders_order
             (customer_id, reference, title, researcher_name, offering, state, intake_completed, degree_id)
           VALUES ($1, $2, $3, $4, 'thesis_proposal', 'intake', TRUE, $5)
           RETURNING id::int AS id`,
          [
            customerId,
            orderReference,
            `پروپوزال ${item.name} ${choice}`,
            "پژوهشگر",
            mastersDegreeId,
          ],
        );
        const orderId = inserted.rows[0].id as number;

        const presented = await sendUpdate({
          text: `price_offer:${orderReference}`,
        });
        expect(presented.status).toBe(200);
        const originalReference = presented.body.price_offer
          .reference as string;
        expect(presented.body.price_offer).toMatchObject({
          standard: { total: 700, days: 7 },
          rush: { total: 850, days: 3 },
        });

        await setRate(...item.rate);

        const selected = await sendUpdate({
          text: `select:${originalReference}:${choice}`,
        });
        expect(selected.status).toBe(200);
        expect(selected.body).toMatchObject({
          view: "price_offer",
          message: expect.stringMatching(persian),
          price_offer: {
            order_reference: orderReference,
            standard: item.current.standard,
            rush: item.current.rush,
          },
        });
        expect(selected.body.message).toContain(
          `${item.current.standard.total}`,
        );
        expect(selected.body.message).toContain(
          `${item.current.rush.total}`,
        );
        expect(selected.body.message).toContain(
          `${item.current.standard.days}`,
        );
        expect(selected.body.message).toContain(`${item.current.rush.days}`);
        const replacementReference = selected.body.price_offer
          .reference as string;
        expect(replacementReference).toEqual(expect.any(String));
        expect(replacementReference).not.toBe(originalReference);
        expect(selected.body.buttons).toEqual([
          {
            text: "انتخاب عادی",
            action: `select:${replacementReference}:standard`,
          },
          {
            text: "انتخاب فوری",
            action: `select:${replacementReference}:rush`,
          },
        ]);

        const stored = await client.query(
          `SELECT reference, standard_total, standard_days, rush_total, rush_days
           FROM quotes_priceoffer
           WHERE order_id = $1
           ORDER BY id`,
          [orderId],
        );
        expect(stored.rows).toEqual([
          {
            reference: originalReference,
            standard_total: 700,
            standard_days: 7,
            rush_total: 850,
            rush_days: 3,
          },
          {
            reference: replacementReference,
            standard_total: item.current.standard.total,
            standard_days: item.current.standard.days,
            rush_total: item.current.rush.total,
            rush_days: item.current.rush.days,
          },
        ]);
      }
    }
  } finally {
    await client.query(
      `UPDATE catalog_rate r
       SET base_price = 700, rush_surcharge = 150,
           standard_days = 7, rush_days = 3
       FROM catalog_offering o, catalog_degree d
       WHERE r.offering_id = o.id AND r.degree_id = d.id
         AND o.key = 'thesis_proposal' AND d.key = 'masters'`,
    );
    await client.end();
  }
});
