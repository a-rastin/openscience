import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("A title edit mutation without a retry key returns 400 and leaves the Order unchanged", async () => {
  const state = readHarnessState();
  const customerId = "830201";
  const reference = "opaque-order-830201";
  const initialTitle = "عنوان اولیه 830201";

  const sendUpdate = async (body: Record<string, unknown>) => {
    const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${state.botApiToken}`,
        "Content-Type": "application/json",
        "X-Telegram-Sender-Id": customerId,
      },
      body: JSON.stringify({
        display_name: `مشتری ${customerId}`,
        chat_type: "private",
        ...body,
      }),
    });
    return { status: response.status, body: await response.json() };
  };

  const started = await sendUpdate({ kind: "message", text: "/start" });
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
      [customerId],
    );
    expect(customer.rows).toHaveLength(1);
    await client.query(
      "INSERT INTO orders_order (customer_id, reference, title, researcher_name, state, offering, version) VALUES ($1, $2, $3, $4, $5, $6, $7)",
      [customer.rows[0].id, reference, initialTitle, "", "awaiting_review", "thesis_proposal", 1],
    );

    const missingKey = await sendUpdate({
      kind: "callback",
      text: `edit_title:${reference}:1`,
      title: "عنوان بدون کلید 830201",
    });
    expect(missingKey.status).toBe(400);
    expect(missingKey.body).toEqual({
      reason: "missing_retry_key",
      action: "provide_retry_key",
    });

    const stored = await client.query(
      "SELECT title, version FROM orders_order WHERE reference = $1",
      [reference],
    );
    expect(stored.rows).toEqual([{ title: initialTitle, version: 1 }]);
  } finally {
    await client.end();
  }
});
