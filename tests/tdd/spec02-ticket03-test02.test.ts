import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Concurrent title edits for version 4 with distinct keys let one succeed and return 409 with the latest authorized version 5", async () => {
  const state = readHarnessState();
  const customerId = "830302";
  const reference = "opaque-order-830302";
  const initialTitle = "عنوان نسخه چهار 830302";
  const firstTitle = "عنوان همزمان الف 830302";
  const secondTitle = "عنوان همزمان ب 830302";

  const sendUpdate = async (
    body: Record<string, unknown>,
    retryKey?: string,
  ) => {
    const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${state.botApiToken}`,
        "Content-Type": "application/json",
        "X-Telegram-Sender-Id": customerId,
        ...(retryKey ? { "Idempotency-Key": retryKey } : {}),
      },
      body: JSON.stringify({
        display_name: `مشتری ${customerId}`,
        chat_type: "private",
        ...body,
      }),
    });
    return { status: response.status, body: await response.json() };
  };

  expect(
    (await sendUpdate({ kind: "message", text: "/start" }, "start-830302")).status,
  ).toBe(200);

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
  try {
    const customer = await client.query(
      "SELECT id FROM access_customer WHERE telegram_id = $1",
      [customerId],
    );
    expect(customer.rows).toHaveLength(1);
    await client.query(
      "INSERT INTO orders_order (customer_id, reference, title, researcher_name, state, offering, version) VALUES ($1, $2, $3, $4, $5, $6, $7)",
      [
        customer.rows[0].id,
        reference,
        initialTitle,
        "",
        "awaiting_review",
        "thesis_proposal",
        4,
      ],
    );

    await lockClient.query("BEGIN");
    await lockClient.query(
      "SELECT id FROM orders_order WHERE reference = $1 FOR UPDATE",
      [reference],
    );

    const edits = Promise.all(
      [firstTitle, secondTitle].map((title, index) =>
        sendUpdate(
          {
            kind: "callback",
            text: `edit_title:${reference}:4`,
            title,
          },
          `retry-830302-edit-${index}`,
        ),
      ),
    );

    await new Promise((resolve) => setTimeout(resolve, 300));
    await lockClient.query("ROLLBACK");
    const results = await edits;
    const statuses = results.map((result) => result.status).sort((a, b) => a - b);
    expect(statuses).toEqual([200, 409]);

    const success = results.find((result) => result.status === 200);
    const conflict = results.find((result) => result.status === 409);
    expect(success?.body).toMatchObject({
      order: { reference, version: 5 },
    });
    const winningTitle = success?.body.order.title;
    expect([firstTitle, secondTitle]).toContain(winningTitle);
    expect(conflict?.body).toEqual({
      reason: "order_version_conflict",
      action: "open_order_detail",
      order: {
        reference,
        title: winningTitle,
        version: 5,
      },
    });

    const reopened = await sendUpdate({
      kind: "callback",
      text: `order:${reference}`,
    });
    expect(reopened.status).toBe(200);
    expect(reopened.body).toMatchObject({
      view: "order_detail",
      order: { reference, title: winningTitle, version: 5 },
    });

    const stored = await client.query(
      "SELECT title, version FROM orders_order WHERE reference = $1",
      [reference],
    );
    expect(stored.rows).toEqual([{ title: winningTitle, version: 5 }]);
  } finally {
    await lockClient.end().catch(() => {});
    await client.end();
  }
});
