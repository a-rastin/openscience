import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Second Customer named as researcher cannot read Order and foreign and unknown references give indistinguishable 404", async () => {
  const state = readHarnessState();
  const ownerId = "706002";
  const otherId = "706003";
  const ownerDisplayName = "مشتری 706002";
  const researcherName = "پژوهشگر سفارش 706002";
  const reference = "opaque-order-706002";
  const unknownReference = "opaque-order-unknown-706002";
  const title = "عنوان سفارش 706002";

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
    senderId: string,
    displayName: string,
    body: Record<string, unknown>,
  ) => {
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

  await control("PUT", {
    memberships: {
      [ownerId]: { status: "member" },
      [otherId]: { status: "member" },
    },
  });

  const ownerStarted = await sendUpdate(ownerId, ownerDisplayName, {
    kind: "message",
    text: "/start",
    chat_type: "private",
  });
  expect(ownerStarted.status).toBe(200);

  const otherStarted = await sendUpdate(otherId, researcherName, {
    kind: "message",
    text: "/start",
    chat_type: "private",
  });
  expect(otherStarted.status).toBe(200);

  const client = new pg.Client({
    host: state.database.host,
    port: state.database.port,
    database: state.database.name,
    user: state.database.user,
    password: state.database.password,
  });
  await client.connect();
  try {
    const owner = await client.query(
      "SELECT id FROM access_customer WHERE telegram_id = $1",
      [ownerId],
    );
    expect(owner.rows).toHaveLength(1);
    await client.query(
      "INSERT INTO orders_order (customer_id, reference, title, researcher_name) VALUES ($1, $2, $3, $4)",
      [owner.rows[0].id, reference, title, researcherName],
    );

    const foreign = await sendUpdate(otherId, researcherName, {
      kind: "callback",
      text: reference,
      chat_type: "private",
    });
    const unknown = await sendUpdate(otherId, researcherName, {
      kind: "callback",
      text: unknownReference,
      chat_type: "private",
    });

    expect(foreign.status).toBe(404);
    expect(unknown.status).toBe(404);
    expect(foreign.body).toEqual(unknown.body);
    expect(foreign.body).toEqual({
      reason: expect.any(String),
      action: expect.any(String),
    });
    const responseText = JSON.stringify(foreign.body);
    for (const protectedValue of [reference, unknownReference, title, researcherName]) {
      expect(responseText).not.toContain(protectedValue);
    }
  } finally {
    await client.end();
  }
});
