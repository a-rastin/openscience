import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("A locked Order refuses an edit with the current version and a foreign reference reveals no title or version", async () => {
  const state = readHarnessState();
  const ownerId = "830303";
  const foreignId = "830309";
  const reference = "opaque-order-830303";
  const initialTitle = "عنوان قفل‌شده 830303";
  const attemptedTitle = "عنوان ویرایش قفل‌شده 830303";
  const foreignTitle = "عنوان ویرایش بیگانه 830303";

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
    (
      await sendUpdate(
        ownerId,
        { kind: "message", text: "/start" },
        "start-830303",
      )
    ).status,
  ).toBe(200);
  expect(
    (
      await sendUpdate(
        foreignId,
        { kind: "message", text: "/start" },
        "start-830309",
      )
    ).status,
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
        "accepted",
        "thesis_proposal",
        4,
      ],
    );

    const locked = await sendUpdate(
      ownerId,
      {
        kind: "callback",
        text: `edit_title:${reference}:4`,
        title: attemptedTitle,
      },
      "retry-830303-locked",
    );
    expect(locked.status).toBe(409);
    expect(locked.body).toEqual({
      reason: "title_locked",
      action: "open_order_detail",
      order: { reference, title: initialTitle, version: 4 },
    });

    const foreign = await sendUpdate(
      foreignId,
      {
        kind: "callback",
        text: `edit_title:${reference}:4`,
        title: foreignTitle,
      },
      "retry-830309-foreign",
    );
    expect(foreign.status).toBe(404);
    expect(foreign.body).toEqual({
      reason: "order_not_found",
      action: "return_to_main_menu",
    });
    const foreignText = JSON.stringify(foreign.body);
    expect(foreignText).not.toContain(initialTitle);
    expect(foreign.body).not.toHaveProperty("order");
    expect(foreignText).not.toContain("version");

    const stored = await client.query(
      "SELECT title, version FROM orders_order WHERE reference = $1",
      [reference],
    );
    expect(stored.rows).toEqual([{ title: initialTitle, version: 4 }]);
  } finally {
    await client.end();
  }
});
