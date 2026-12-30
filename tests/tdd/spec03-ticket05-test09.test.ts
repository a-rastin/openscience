import pg from "pg";
import { expect, test } from "vitest";
import {
  createManagerSession,
  fetchAdminPage,
  postAdminForm,
} from "../harness/admin";
import { readHarnessState } from "../harness/state";

test("Racing selection against a Manager edit either requires a fresh choice or fixes the displayed terms", async () => {
  const state = readHarnessState();
  const senderId = "930559";
  const displayName = "مشتری 930559";
  const username = "manager-930559";
  const sessionid = await createManagerSession(username);
  const firstOrderReference = "opaque-order-930559-edit-first";
  const secondOrderReference = "opaque-order-930559-select-first";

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

  const connection = {
    host: state.database.host,
    port: state.database.port,
    database: state.database.name,
    user: state.database.user,
    password: state.database.password,
  };
  const client = new pg.Client(connection);
  const lockClient = new pg.Client(connection);
  await client.connect();
  await lockClient.connect();

  let rateId: number | undefined;
  let originalRate: Record<string, number> | undefined;

  const currentRate = async () => {
    const result = await client.query(
      `SELECT r.id::int AS id, r.base_price, r.rush_surcharge,
              r.standard_days, r.rush_days, r.version
       FROM catalog_rate r
       JOIN catalog_offering o ON o.id = r.offering_id
       JOIN catalog_degree d ON d.id = r.degree_id
       WHERE o.key = 'thesis_proposal' AND d.key = 'masters'`,
    );
    return result.rows[0] as Record<string, number>;
  };

  const postEdit = async (
    terms: {
      base_price: number;
      rush_surcharge: number;
      standard_days: number;
      rush_days: number;
    },
    version: number,
  ) => {
    const path = `/admin/catalog/rate/${rateId}/change/`;
    const page = await fetchAdminPage(state, path, sessionid);
    expect(page.status, page.html.slice(0, 500)).toBe(200);
    return postAdminForm(state, path, sessionid, page, {
      ...Object.fromEntries(
        Object.entries(terms).map(([key, value]) => [key, String(value)]),
      ),
      version: String(version),
      _save: "Save",
    });
  };

  try {
    rateId = (await currentRate()).id;
    const original = await currentRate();
    originalRate = {
      base_price: original.base_price,
      rush_surcharge: original.rush_surcharge,
      standard_days: original.standard_days,
      rush_days: original.rush_days,
      version: original.version,
    };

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
       VALUES
         ($1, $2, $3, $4, 'thesis_proposal', 'intake', TRUE, $5),
         ($1, $6, $7, $4, 'thesis_proposal', 'intake', TRUE, $5)
       RETURNING id::int AS id, reference`,
      [
        customerId,
        firstOrderReference,
        "پروپوزال رقابت اول",
        "پژوهشگر",
        mastersDegreeId,
        secondOrderReference,
        "پروپوزال رقابت دوم",
      ],
    );
    const orderIds = Object.fromEntries(
      inserted.rows.map((row) => [row.reference, row.id as number]),
    );

    const firstPresented = await sendUpdate({
      text: `price_offer:${firstOrderReference}`,
    });
    expect(firstPresented.status).toBe(200);
    expect(firstPresented.body.price_offer).toMatchObject({
      standard: { total: 700, days: 7 },
      rush: { total: 850, days: 3 },
    });
    const firstOfferReference = firstPresented.body.price_offer
      .reference as string;

    await lockClient.query("BEGIN");
    await lockClient.query("SELECT id FROM catalog_rate WHERE id = $1 FOR UPDATE", [
      rateId,
    ]);
    const editFirst = postEdit(
      {
        base_price: 801,
        rush_surcharge: 150,
        standard_days: 9,
        rush_days: 4,
      },
      originalRate.version,
    );
    await new Promise((resolve) => setTimeout(resolve, 300));
    const selectSecond = sendUpdate(
      { text: `select:${firstOfferReference}:standard` },
      "retry-930559-first",
    );
    await new Promise((resolve) => setTimeout(resolve, 300));
    await lockClient.query("COMMIT");

    const [editFirstResult, selectSecondResult] = await Promise.all([
      editFirst,
      selectSecond,
    ]);
    expect(editFirstResult.status).toBe(302);
    expect(selectSecondResult.status).toBe(200);
    expect(selectSecondResult.body).toMatchObject({
      view: "price_offer",
      price_offer: {
        order_reference: firstOrderReference,
        standard: { total: 801, days: 9 },
        rush: { total: 951, days: 4 },
      },
    });
    expect(
      (
        await client.query(
          "SELECT count(*)::int AS count FROM quotes_quote WHERE order_id = $1",
          [orderIds[firstOrderReference]],
        )
      ).rows[0].count,
    ).toBe(0);
    expect(
      (
        await client.query(
          `SELECT count(*)::int AS count
           FROM payments_paymentobligation o
           JOIN quotes_quote q ON q.id = o.quote_id
           WHERE q.order_id = $1`,
          [orderIds[firstOrderReference]],
        )
      ).rows[0].count,
    ).toBe(0);
    expect(
      (
        await client.query(
          "SELECT state FROM orders_order WHERE id = $1",
          [orderIds[firstOrderReference]],
        )
      ).rows[0].state,
    ).toBe("awaiting_selection");

    const secondPresented = await sendUpdate({
      text: `price_offer:${secondOrderReference}`,
    });
    expect(secondPresented.status).toBe(200);
    expect(secondPresented.body.price_offer).toMatchObject({
      standard: { total: 801, days: 9 },
      rush: { total: 951, days: 4 },
    });
    const secondOfferReference = secondPresented.body.price_offer
      .reference as string;
    const rateBeforeSecondRace = await currentRate();

    await lockClient.query("BEGIN");
    await lockClient.query("SELECT id FROM catalog_rate WHERE id = $1 FOR UPDATE", [
      rateId,
    ]);
    const selectFirst = sendUpdate(
      { text: `select:${secondOfferReference}:standard` },
      "retry-930559-second",
    );
    await new Promise((resolve) => setTimeout(resolve, 300));
    const editSecond = postEdit(
      {
        base_price: 900,
        rush_surcharge: 200,
        standard_days: 10,
        rush_days: 5,
      },
      rateBeforeSecondRace.version,
    );
    await new Promise((resolve) => setTimeout(resolve, 300));
    await lockClient.query("COMMIT");

    const [selectFirstResult, editSecondResult] = await Promise.all([
      selectFirst,
      editSecond,
    ]);
    expect(editSecondResult.status).toBe(302);
    expect(selectFirstResult.status).toBe(200);
    expect(selectFirstResult.body).toMatchObject({
      view: "quote",
      quote: {
        order_reference: secondOrderReference,
        option: "standard",
        total: 801,
        duration: 9,
        deposit: 401,
        final_payment: 400,
      },
    });
    const secondQuote = await client.query(
      "SELECT option, total, duration FROM quotes_quote WHERE order_id = $1",
      [orderIds[secondOrderReference]],
    );
    expect(secondQuote.rows).toEqual([
      { option: "standard", total: 801, duration: 9 },
    ]);
    const secondObligations = await client.query(
      `SELECT o.kind, o.amount
       FROM payments_paymentobligation o
       JOIN quotes_quote q ON q.id = o.quote_id
       WHERE q.order_id = $1 ORDER BY o.kind`,
      [orderIds[secondOrderReference]],
    );
    expect(secondObligations.rows).toEqual([
      { kind: "deposit", amount: 401 },
      { kind: "final_payment", amount: 400 },
    ]);
    expect((await currentRate()).base_price).toBe(900);
  } finally {
    await lockClient.query("ROLLBACK").catch(() => {});
    if (rateId !== undefined && originalRate) {
      await client
        .query(
          `UPDATE catalog_rate
           SET base_price = $1, rush_surcharge = $2, standard_days = $3,
               rush_days = $4, version = $5
           WHERE id = $6`,
          [
            originalRate.base_price,
            originalRate.rush_surcharge,
            originalRate.standard_days,
            originalRate.rush_days,
            originalRate.version,
            rateId,
          ],
        )
        .catch(() => {});
      await client
        .query(
          "DELETE FROM audit_manageraction WHERE target_type = 'rate' AND target_id = $1",
          [String(rateId)],
        )
        .catch(() => {});
    }
    await lockClient.end().catch(() => {});
    await client.end();
  }
}, 60_000);
