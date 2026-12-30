import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Retrying a committed title edit after a dropped response returns the version 5 result with the same pending work identifiers", async () => {
  const state = readHarnessState();
  const customerId = "830202";
  const reference = "opaque-order-830202";
  const initialTitle = "عنوان نسخه چهار 830202";
  const editedTitle = "عنوان نسخه پنج 830202";
  const retryKey = "retry-830202-edit";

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
      [customer.rows[0].id, reference, initialTitle, "", "awaiting_review", "thesis_proposal", 4],
    );

    const edit = {
      kind: "callback",
      text: `edit_title:${reference}:4`,
      title: editedTitle,
    };
    const first = await sendUpdate(edit);
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({
      order: { reference, title: editedTitle, version: 5 },
    });
    expect(Array.isArray(first.body.pending_work_ids)).toBe(true);

    const retried = await sendUpdate(edit);
    expect(retried.status).toBe(200);
    expect(retried.body).toEqual(first.body);
    expect(retried.body.pending_work_ids).toEqual(first.body.pending_work_ids);

    const stored = await client.query(
      "SELECT title, version FROM orders_order WHERE reference = $1",
      [reference],
    );
    expect(stored.rows).toEqual([{ title: editedTitle, version: 5 }]);

    const retries = await client.query(
      "SELECT action, retry_key, input, result, result_status, pending_work_ids FROM access_mutationretry WHERE retry_key = $1",
      [retryKey],
    );
    expect(retries.rows).toHaveLength(1);
    expect(retries.rows[0]).toMatchObject({
      action: "edit_title",
      retry_key: retryKey,
      input: { reference, version: 4, title: editedTitle },
      result_status: 200,
      pending_work_ids: first.body.pending_work_ids,
    });
    expect(retries.rows[0].result).toEqual(first.body);
  } finally {
    await client.end();
  }
});
