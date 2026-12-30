import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Swapping file references between Orders of the same Customer returns indistinguishable 404 without changing records", async () => {
  const state = readHarnessState();
  const acknowledgement = { message: "درخواست شما دریافت شد." };
  const senderId = "709001";
  const displayName = "مشتری 709001";
  const firstOrderReference = "opaque-order-709001-a";
  const secondOrderReference = "opaque-order-709001-b";
  const firstFileReference = "opaque-file-709001-a";
  const secondFileReference = "opaque-file-709001-b";
  const unknownFileReference = "opaque-file-unknown-709001";
  const firstTitle = "عنوان سفارش 709001 الف";
  const secondTitle = "عنوان سفارش 709001 ب";
  const researcherName = "پژوهشگر سفارش 709001";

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
      body: JSON.stringify({ display_name: displayName, ...body }),
    });
    return { status: response.status, body: await response.json() };
  };

  await control("PUT", { memberships: { [senderId]: { status: "member" } } });
  const started = await sendUpdate({
    kind: "message",
    text: "/start",
    chat_type: "private",
  });
  expect(started.status).toBe(200);

  const client = new pg.Client({
    host: state.database.host,
    port: state.database.port,
    database: state.database.name,
    user: state.database.user,
    password: state.database.password,
  });
  await client.connect();
  try {
    const customer = await client.query(
      "SELECT id FROM access_customer WHERE telegram_id = $1",
      [senderId],
    );
    expect(customer.rows).toHaveLength(1);
    const customerId = customer.rows[0].id;
    const orders = await client.query(
      "INSERT INTO orders_order (customer_id, reference, title, researcher_name) VALUES ($1, $2, $3, $4), ($1, $5, $6, $4) RETURNING id, reference",
      [
        customerId,
        firstOrderReference,
        firstTitle,
        researcherName,
        secondOrderReference,
        secondTitle,
      ],
    );
    const orderIds = Object.fromEntries(
      orders.rows.map((row) => [row.reference, row.id]),
    );
    expect(orderIds).toHaveProperty(firstOrderReference);
    expect(orderIds).toHaveProperty(secondOrderReference);
    await client.query(
      "INSERT INTO orders_filereference (order_id, reference) VALUES ($1, $2), ($3, $4)",
      [
        orderIds[firstOrderReference],
        firstFileReference,
        orderIds[secondOrderReference],
        secondFileReference,
      ],
    );

    const swapped = await sendUpdate({
      kind: "callback",
      text: `file:${firstOrderReference}:${secondFileReference}`,
      chat_type: "private",
    });
    const unknown = await sendUpdate({
      kind: "callback",
      text: `file:${firstOrderReference}:${unknownFileReference}`,
      chat_type: "private",
    });

    expect(swapped.status).toBe(404);
    expect(unknown.status).toBe(404);
    expect(swapped.body).toEqual(unknown.body);
    expect(swapped.body).toEqual({
      reason: expect.any(String),
      action: expect.any(String),
    });
    const responseText = JSON.stringify(swapped.body);
    for (const protectedValue of [
      firstOrderReference,
      secondOrderReference,
      firstFileReference,
      secondFileReference,
      unknownFileReference,
      firstTitle,
      secondTitle,
      researcherName,
    ]) {
      expect(responseText).not.toContain(protectedValue);
    }

    const stored = await client.query(
      `SELECT order_id, reference FROM orders_filereference
       WHERE order_id = ANY($1::int[])
       ORDER BY reference`,
      [[orderIds[firstOrderReference], orderIds[secondOrderReference]]],
    );
    expect(stored.rows).toEqual([
      { order_id: orderIds[firstOrderReference], reference: firstFileReference },
      { order_id: orderIds[secondOrderReference], reference: secondFileReference },
    ]);

    const matched = await sendUpdate({
      kind: "callback",
      text: `file:${firstOrderReference}:${firstFileReference}`,
      chat_type: "private",
    });
    expect(matched.status).toBe(200);
    expect(matched.body).toEqual(acknowledgement);
  } finally {
    await client.end();
  }
});
