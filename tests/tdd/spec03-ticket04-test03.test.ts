import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Selection enforces access and rejects unknown choices or mismatched references without exposing terms", async () => {
  const state = readHarnessState();
  const senderId = "930543";
  const otherSenderId = "930544";
  const displayName = "مشتری 930543";
  const firstOrderReference = "opaque-order-930543-first";
  const secondOrderReference = "opaque-order-930543-second";
  const otherOrderReference = "opaque-order-930544-other";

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
    headers: Record<string, string> = {},
  ) => {
    const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${state.botApiToken}`,
        "Content-Type": "application/json",
        "X-Telegram-Sender-Id": sender,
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

  const setRate = async (base: number, surcharge: number) => {
    await client.query(
      `UPDATE catalog_rate r
       SET base_price = $1, rush_surcharge = $2
       FROM catalog_offering o, catalog_degree d
       WHERE r.offering_id = o.id AND r.degree_id = d.id
         AND o.key = 'thesis_proposal' AND d.key = 'masters'`,
      [base, surcharge],
    );
  };

  try {
    await control("PUT", {
      memberships: {
        [senderId]: { status: "member" },
        [otherSenderId]: { status: "member" },
      },
    });
    for (const sender of [senderId, otherSenderId]) {
      expect(
        (await sendUpdate(sender, { kind: "message", text: "/start" })).status,
      ).toBe(200);
    }
    const customers = await client.query(
      "SELECT id::int AS id, telegram_id FROM access_customer WHERE telegram_id = ANY($1)",
      [[senderId, otherSenderId]],
    );
    const byTelegram = Object.fromEntries(
      customers.rows.map((row) => [row.telegram_id, row.id as number]),
    );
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
         ($1, $6, $7, $4, 'thesis_proposal', 'intake', TRUE, $5),
         ($8, $9, $10, $4, 'thesis_proposal', 'intake', TRUE, $5)
       RETURNING id::int AS id, reference`,
      [
        byTelegram[senderId],
        firstOrderReference,
        "پروپوزال اول",
        "پژوهشگر",
        mastersDegreeId,
        secondOrderReference,
        "پروپوزال دوم",
        byTelegram[otherSenderId],
        otherOrderReference,
        "پروپوزال مشتری دیگر",
      ],
    );
    const orderIds = Object.fromEntries(
      inserted.rows.map((row) => [row.reference, row.id as number]),
    );

    const present = async (sender: string, reference: string) => {
      const presented = await sendUpdate(sender, {
        text: `price_offer:${reference}`,
      });
      expect(presented.status).toBe(200);
      return presented.body.price_offer.reference as string;
    };
    const firstOffer = await present(senderId, firstOrderReference);
    const secondOffer = await present(senderId, secondOrderReference);
    const otherOffer = await present(otherSenderId, otherOrderReference);

    const snapshot = async () => {
      const orders = await client.query(
        `SELECT reference, state FROM orders_order
         WHERE id = ANY($1) ORDER BY reference`,
        [Object.values(orderIds)],
      );
      const offers = await client.query(
        `SELECT reference FROM quotes_priceoffer
         WHERE order_id = ANY($1) ORDER BY id`,
        [Object.values(orderIds)],
      );
      return { orders: orders.rows, offers: offers.rows };
    };
    const before = await snapshot();
    await setRate(710, 160);

    const leaked = ["استار", "700", "850", "710", "870"];
    const assertHidden = (body: unknown) => {
      const serialized = JSON.stringify(body);
      for (const value of leaked) {
        expect(serialized).not.toContain(value);
      }
      for (const reference of [
        firstOffer,
        secondOffer,
        otherOffer,
        firstOrderReference,
        secondOrderReference,
        otherOrderReference,
      ]) {
        expect(serialized).not.toContain(reference);
      }
    };

    const foreign = await sendUpdate(senderId, {
      text: `select:${otherOffer}:standard`,
    });
    const unknown = await sendUpdate(senderId, {
      text: "select:opaque-unknown-offer:standard",
    });
    expect(foreign.status).toBe(404);
    expect(unknown.status).toBe(404);
    expect(foreign.body).toEqual(unknown.body);
    assertHidden(foreign.body);

    const unknownChoice = await sendUpdate(senderId, {
      text: `select:${firstOffer}:vip`,
    });
    expect(unknownChoice.status).toBe(400);
    expect(unknownChoice.body).toMatchObject({ reason: expect.any(String) });
    assertHidden(unknownChoice.body);

    const mismatchedOrder = await sendUpdate(senderId, {
      text: `select:${firstOffer}:standard`,
      order_reference: secondOrderReference,
    });
    expect(mismatchedOrder.status).toBe(404);
    expect(mismatchedOrder.body).toEqual(unknown.body);

    const mismatchedOffer = await sendUpdate(senderId, {
      text: `select:${firstOffer}:standard`,
      price_offer_reference: secondOffer,
    });
    expect(mismatchedOffer.status).toBe(404);
    expect(mismatchedOffer.body).toEqual(unknown.body);

    const group = await sendUpdate(senderId, {
      text: `select:${firstOffer}:standard`,
      chat_type: "group",
    });
    expect(group.status).toBe(403);
    expect(group.body).toMatchObject({ reason: "private_chat_required" });
    assertHidden(group.body);

    await control("PUT", {
      memberships: {
        [senderId]: { status: "left" },
        [otherSenderId]: { status: "member" },
      },
    });
    const nonMember = await sendUpdate(senderId, {
      text: `select:${firstOffer}:standard`,
    });
    expect(nonMember.status).toBe(403);
    expect(nonMember.body).toMatchObject({
      reason: "channel_membership_required",
    });
    assertHidden(nonMember.body);

    expect(await snapshot()).toEqual(before);
  } finally {
    await setRate(700, 150).catch(() => {});
    await client.end();
  }
});
