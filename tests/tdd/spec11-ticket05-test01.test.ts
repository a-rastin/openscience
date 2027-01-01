import pg from "pg";
import { expect, test } from "vitest";
import {
  createManagerSession,
  fetchAdminPage,
  postAdminForm,
} from "../harness/admin";
import { readHarnessState } from "../harness/state";

test("A Manager reprices one Degree from the dashboard while a selected Quote stays fixed and a stale Price Offer requires reselection", async () => {
  const state = readHarnessState();
  const manager = "manager-110501";
  const sessionid = await createManagerSession(manager);
  const senderId = "110501";
  const client = new pg.Client({ ...state.database });
  await client.connect();

  const control = async (body?: unknown) => {
    const response = await fetch(`${state.telegramApiBaseUrl}/__control`, {
      method: "PUT",
      headers: body === undefined ? undefined : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    expect(response.status).toBe(200);
  };
  const sendUpdate = async (text: string) => {
    const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${state.botApiToken}`,
        "Content-Type": "application/json",
        "X-Telegram-Sender-Id": senderId,
      },
      body: JSON.stringify({
        display_name: "مشتری 110501",
        chat_type: "private",
        kind: "callback",
        text,
      }),
    });
    return { status: response.status, body: await response.json() };
  };

  let rateId: number | undefined;
  let originalRate:
    | {
        base_price: number;
        rush_surcharge: number;
        standard_days: number;
        rush_days: number;
        version: number;
      }
    | undefined;
  const orderIds: number[] = [];
  try {
    await control({ memberships: { [senderId]: { status: "member" } } });
    expect((await sendUpdate("/start")).status).toBe(200);
    const customerId = (
      await client.query(
        "SELECT id::int AS id FROM access_customer WHERE telegram_id = $1",
        [senderId],
      )
    ).rows[0].id as number;
    const mastersId = (
      await client.query(
        "SELECT id::int AS id FROM catalog_degree WHERE key = 'masters'",
      )
    ).rows[0].id as number;
    const rate = (
      await client.query(
        `SELECT r.id::int AS id, r.base_price, r.rush_surcharge,
                r.standard_days, r.rush_days, r.version
         FROM catalog_rate r
         JOIN catalog_offering o ON o.id = r.offering_id
         WHERE o.key = 'thesis' AND r.degree_id = $1`,
        [mastersId],
      )
    ).rows[0];
    rateId = rate.id;
    originalRate = {
      base_price: rate.base_price,
      rush_surcharge: rate.rush_surcharge,
      standard_days: rate.standard_days,
      rush_days: rate.rush_days,
      version: rate.version,
    };
    const otherDegree = (
      await client.query(
        `SELECT r.base_price, r.rush_surcharge, r.standard_days, r.rush_days
         FROM catalog_rate r
         JOIN catalog_offering o ON o.id = r.offering_id
         JOIN catalog_degree d ON d.id = r.degree_id
         WHERE o.key = 'thesis' AND d.key = 'phd'`,
      )
    ).rows[0];

    const insertOrder = async (reference: string) => {
      const row = await client.query(
        `INSERT INTO orders_order
           (customer_id, reference, title, researcher_name, offering, state,
            intake_completed, degree_id, version)
         VALUES ($1, $2, $3, 'پژوهشگر', 'thesis', 'intake', TRUE, $4, 1)
         RETURNING id::int AS id`,
        [customerId, reference, `سفارش ${reference}`, mastersId],
      );
      const id = row.rows[0].id as number;
      orderIds.push(id);
      return id;
    };

    const selectedOrderId = await insertOrder("reprice-selected-110501");
    const presentedForSelection = await sendUpdate(
      "price_offer:reprice-selected-110501",
    );
    expect(presentedForSelection.status).toBe(200);
    expect(presentedForSelection.body.price_offer).toMatchObject({
      standard: { total: 2500, days: 21 },
      rush: { total: 3300, days: 7 },
    });
    const selected = await sendUpdate(
      `select:${presentedForSelection.body.price_offer.reference}:standard`,
    );
    expect(selected.status).toBe(200);
    expect(selected.body.quote).toMatchObject({
      option: "standard",
      total: 2500,
      duration: 21,
      deposit: 1250,
      final_payment: 1250,
    });
    const originalQuote = (
      await client.query(
        `SELECT q.id::int AS id, q.option, q.total, q.duration
         FROM quotes_quote q WHERE q.order_id = $1`,
        [selectedOrderId],
      )
    ).rows;
    expect(originalQuote).toHaveLength(1);
    const originalObligations = (
      await client.query(
        `SELECT kind, amount, status
         FROM payments_paymentobligation
         WHERE quote_id = $1 ORDER BY kind`,
        [originalQuote[0].id],
      )
    ).rows;
    expect(originalObligations).toEqual([
      { kind: "deposit", amount: 1250, status: "unpaid" },
      { kind: "final_payment", amount: 1250, status: "unpaid" },
    ]);

    const staleOrderId = await insertOrder("reprice-stale-110501");
    const staleOffer = await sendUpdate("price_offer:reprice-stale-110501");
    expect(staleOffer.status).toBe(200);
    const staleOfferReference = staleOffer.body.price_offer.reference as string;

    const ratePath = `/admin/catalog/rate/${rateId}/change/`;
    const ratePage = await fetchAdminPage(state, ratePath, sessionid);
    expect(ratePage.status, ratePage.html.slice(0, 500)).toBe(200);
    const edited = await postAdminForm(state, ratePath, sessionid, ratePage, {
      base_price: "3100",
      rush_surcharge: "900",
      standard_days: "20",
      rush_days: "6",
      version: String(originalRate.version),
      correlation_key: "reprice-rate-110501",
      reason: "Repricing after quote selection",
      _save: "Save",
    });
    expect(edited.status, edited.html.slice(0, 500)).toBe(302);

    const selectedOrder = await client.query(
      "SELECT state FROM orders_order WHERE id = $1",
      [selectedOrderId],
    );
    expect(selectedOrder.rows[0].state).toBe("awaiting_deposit");
    expect(
      (
        await client.query(
          "SELECT option, total, duration FROM quotes_quote WHERE order_id = $1",
          [selectedOrderId],
        )
      ).rows,
    ).toEqual(originalQuote.map(({ option, total, duration }) => ({ option, total, duration })));
    expect(
      (
        await client.query(
          `SELECT kind, amount, status
           FROM payments_paymentobligation
           WHERE quote_id = $1 ORDER BY kind`,
          [originalQuote[0].id],
        )
      ).rows,
    ).toEqual(originalObligations);
    expect(
      (
        await client.query(
          `SELECT r.base_price, r.rush_surcharge, r.standard_days, r.rush_days
           FROM catalog_rate r
           JOIN catalog_offering o ON o.id = r.offering_id
           JOIN catalog_degree d ON d.id = r.degree_id
           WHERE o.key = 'thesis' AND d.key = 'phd'`,
        )
      ).rows[0],
    ).toEqual(otherDegree);

    const nextOrderId = await insertOrder("reprice-next-110501");
    const nextOffer = await sendUpdate("price_offer:reprice-next-110501");
    expect(nextOffer.status).toBe(200);
    expect(nextOffer.body.price_offer).toMatchObject({
      standard: { total: 3100, days: 20 },
      rush: { total: 4000, days: 6 },
    });
    expect(nextOffer.body.message).toContain("3,100");
    expect(nextOffer.body.message).toContain("4,000");
    expect(nextOffer.body.message).toContain("20");
    expect(nextOffer.body.message).toContain("6");

    const reselect = await sendUpdate(`select:${staleOfferReference}:rush`);
    expect(reselect.status).toBe(200);
    expect(reselect.body).toMatchObject({
      view: "price_offer",
      price_offer: {
        standard: { total: 3100, days: 20 },
        rush: { total: 4000, days: 6 },
      },
    });
    const replacementReference = reselect.body.price_offer.reference as string;
    expect(replacementReference).not.toBe(staleOfferReference);
    expect(reselect.body.buttons).toEqual([
      {
        text: "انتخاب عادی",
        action: `select:${replacementReference}:standard`,
      },
      {
        text: "انتخاب فوری",
        action: `select:${replacementReference}:rush`,
      },
    ]);
    expect(
      (
        await client.query(
          "SELECT state FROM orders_order WHERE id = $1",
          [staleOrderId],
        )
      ).rows[0].state,
    ).toBe("awaiting_selection");
    expect(
      (
        await client.query(
          "SELECT count(*)::int AS count FROM quotes_quote WHERE order_id = $1",
          [staleOrderId],
        )
      ).rows[0].count,
    ).toBe(0);
    expect(
      (
        await client.query(
          `SELECT reference, standard_total, standard_days, rush_total, rush_days
           FROM quotes_priceoffer
           WHERE order_id = $1 ORDER BY id`,
          [staleOrderId],
        )
      ).rows,
    ).toEqual([
      {
        reference: staleOfferReference,
        standard_total: 2500,
        standard_days: 21,
        rush_total: 3300,
        rush_days: 7,
      },
      {
        reference: replacementReference,
        standard_total: 3100,
        standard_days: 20,
        rush_total: 4000,
        rush_days: 6,
      },
    ]);
    expect(
      (
        await client.query(
          "SELECT count(*)::int AS count FROM quotes_quote WHERE order_id = $1",
          [nextOrderId],
        )
      ).rows[0].count,
    ).toBe(0);

    const audit = await client.query(
      `SELECT u.username, a.operation, a.target_type, a.target_id
       FROM audit_manageraction a
       JOIN auth_user u ON u.id = a.manager_id
       WHERE a.correlation_key = $1`,
      ["reprice-rate-110501"],
    );
    expect(audit.rows).toEqual([
      {
        username: manager,
        operation: "update_rate",
        target_type: "rate",
        target_id: String(rateId),
      },
    ]);
  } finally {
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
    }
    if (orderIds.length > 0) {
      await client
        .query(
          `DELETE FROM payments_paymentobligation
           WHERE quote_id IN (SELECT id FROM quotes_quote WHERE order_id = ANY($1))`,
          [orderIds],
        )
        .catch(() => {});
      await client
        .query("DELETE FROM quotes_quote WHERE order_id = ANY($1)", [orderIds])
        .catch(() => {});
      await client
        .query("DELETE FROM quotes_priceoffer WHERE order_id = ANY($1)", [
          orderIds,
        ])
        .catch(() => {});
      await client
        .query("DELETE FROM orders_order WHERE id = ANY($1)", [orderIds])
        .catch(() => {});
    }
    await client
      .query("DELETE FROM audit_manageraction WHERE correlation_key = $1", [
        "reprice-rate-110501",
      ])
      .catch(() => {});
    await client.end();
  }
}, 60_000);
