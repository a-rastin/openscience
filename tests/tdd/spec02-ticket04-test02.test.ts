import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Unknown and foreign Order references are indistinguishable while a stale edit offers the latest version without overwriting", async () => {
  const state = readHarnessState();
  const ownerId = "840411";
  const foreignId = "840412";
  const reference = "opaque-order-840411";
  const initialTitle = "عنوان نسخه دوم 840411";
  const staleTitle = "عنوان کهنه 840411";
  const foreignTitle = "عنوان بیگانه 840411";

  const sendUpdate = async (
    senderId: string,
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
        display_name: `مشتری ${senderId}`,
        chat_type: "private",
        ...body,
      }),
    });
    return { status: response.status, body: await response.json() };
  };

  expect(
    (await sendUpdate(ownerId, { kind: "message", text: "/start" })).status,
  ).toBe(200);
  expect(
    (await sendUpdate(foreignId, { kind: "message", text: "/start" })).status,
  ).toBe(200);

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
      "INSERT INTO orders_order (customer_id, reference, title, researcher_name, state, offering, version) VALUES ($1, $2, $3, $4, $5, $6, $7)",
      [
        owner.rows[0].id,
        reference,
        initialTitle,
        "",
        "awaiting_review",
        "thesis_proposal",
        2,
      ],
    );

    const unknown = await sendUpdate(ownerId, {
      kind: "callback",
      text: "order:opaque-unknown-840411",
    });
    const foreign = await sendUpdate(foreignId, {
      kind: "callback",
      text: `order:${reference}`,
    });
    expect(unknown.status).toBe(404);
    expect(foreign.status).toBe(404);
    expect(unknown.body).toEqual({
      reason: "order_not_found",
      action: "return_to_main_menu",
    });
    expect(foreign.body).toEqual(unknown.body);
    expect(JSON.stringify(foreign.body)).toBe(JSON.stringify(unknown.body));
    for (const body of [unknown.body, foreign.body]) {
      const serialized = JSON.stringify(body);
      expect(serialized).not.toContain(reference);
      expect(serialized).not.toContain(initialTitle);
      expect(serialized).not.toContain("version");
      expect(body).not.toHaveProperty("order");
    }

    const unknownEdit = await sendUpdate(
      ownerId,
      {
        kind: "callback",
        text: "edit_title:opaque-unknown-840411:1",
        title: staleTitle,
      },
      "retry-840411-unknown-edit",
    );
    const foreignEdit = await sendUpdate(
      foreignId,
      {
        kind: "callback",
        text: `edit_title:${reference}:1`,
        title: foreignTitle,
      },
      "retry-840412-foreign-edit",
    );
    expect(unknownEdit.status).toBe(404);
    expect(foreignEdit.status).toBe(404);
    expect(foreignEdit.body).toEqual(unknownEdit.body);

    const stale = await sendUpdate(
      ownerId,
      {
        kind: "callback",
        text: `edit_title:${reference}:1`,
        title: staleTitle,
      },
      "retry-840411-stale",
    );
    expect(stale.status).toBe(409);
    expect(stale.body).toEqual({
      reason: "order_version_conflict",
      action: "open_order_detail",
      order: {
        reference,
        title: initialTitle,
        version: 2,
      },
    });

    const stored = await client.query(
      "SELECT title, version FROM orders_order WHERE reference = $1",
      [reference],
    );
    expect(stored.rows).toEqual([{ title: initialTitle, version: 2 }]);

    const reopened = await sendUpdate(ownerId, {
      kind: "callback",
      text: `order:${reference}`,
    });
    expect(reopened.status).toBe(200);
    expect(reopened.body).toMatchObject({
      view: "order_detail",
      order: { reference, title: initialTitle, version: 2 },
    });
  } finally {
    await client.end();
  }
});
