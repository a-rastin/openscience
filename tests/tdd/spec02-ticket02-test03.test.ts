import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Two simultaneous identical title edit requests commit one change and return the same result", async () => {
  const state = readHarnessState();
  const customerId = "830203";
  const reference = "opaque-order-830203";
  const initialTitle = "عنوان اولیه 830203";
  const editedTitle = "عنوان همزمان 830203";
  const retryKey = "retry-830203-edit";

  const sendUpdate = async (body: Record<string, unknown>) => {
    const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${state.botApiToken}`,
        "Content-Type": "application/json",
        "X-Telegram-Sender-Id": customerId,
        "Idempotency-Key": retryKey,
      },
      body: JSON.stringify({
        display_name: `مشتری ${customerId}`,
        chat_type: "private",
        ...body,
      }),
    });
    return { status: response.status, body: await response.json() };
  };

  await sendUpdate({ kind: "message", text: "/start" });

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

    const edit = {
      kind: "callback",
      text: `edit_title:${reference}:1`,
      title: editedTitle,
    };
    const [first, second] = await Promise.all([
      sendUpdate(edit),
      sendUpdate(edit),
    ]);
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(first.body).toEqual(second.body);
    expect(first.body).toMatchObject({
      order: { reference, title: editedTitle, version: 2 },
    });

    const stored = await client.query(
      "SELECT title, version FROM orders_order WHERE reference = $1",
      [reference],
    );
    expect(stored.rows).toEqual([{ title: editedTitle, version: 2 }]);

    const retries = await client.query(
      "SELECT retry_key FROM access_mutationretry WHERE retry_key = $1",
      [retryKey],
    );
    expect(retries.rows).toEqual([{ retry_key: retryKey }]);
  } finally {
    await client.end();
  }
});
