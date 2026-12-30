import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Rolling back a failed title edit leaves no successful retry result and permits a retry", async () => {
  const state = readHarnessState();
  const customerId = "830204";
  const reference = "opaque-order-830204";
  const initialTitle = "عنوان اولیه 830204";
  const failedTitle = "عنوان ناموفق 830204";
  const retryKey = "retry-830204-edit";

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
    await client.query(`
      CREATE OR REPLACE FUNCTION fail_spec02_t02_update() RETURNS trigger AS $$
      BEGIN
        IF NEW.title = '${failedTitle}' THEN
          RAISE EXCEPTION 'injected transaction failure';
        END IF;
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql
    `);
    await client.query(
      "CREATE TRIGGER fail_spec02_t02_update_trigger BEFORE UPDATE ON orders_order FOR EACH ROW EXECUTE FUNCTION fail_spec02_t02_update()",
    );

    const edit = {
      kind: "callback",
      text: `edit_title:${reference}:1`,
      title: failedTitle,
    };
    const failed = await sendUpdate(edit);
    expect(failed.status).toBe(503);
    expect(failed.body).toEqual({
      reason: "temporary_failure",
      action: "retry_with_same_request",
    });

    const noRetry = await client.query(
      "SELECT retry_key FROM access_mutationretry WHERE retry_key = $1",
      [retryKey],
    );
    expect(noRetry.rows).toHaveLength(0);
    const unchanged = await client.query(
      "SELECT title, version FROM orders_order WHERE reference = $1",
      [reference],
    );
    expect(unchanged.rows).toEqual([{ title: initialTitle, version: 1 }]);

    await client.query("DROP TRIGGER fail_spec02_t02_update_trigger ON orders_order");
    await client.query("DROP FUNCTION fail_spec02_t02_update()");

    const retried = await sendUpdate(edit);
    expect(retried.status).toBe(200);
    expect(retried.body).toMatchObject({
      order: { reference, title: failedTitle, version: 2 },
    });

    const stored = await client.query(
      "SELECT title, version FROM orders_order WHERE reference = $1",
      [reference],
    );
    expect(stored.rows).toEqual([{ title: failedTitle, version: 2 }]);
    const retries = await client.query(
      "SELECT retry_key FROM access_mutationretry WHERE retry_key = $1",
      [retryKey],
    );
    expect(retries.rows).toEqual([{ retry_key: retryKey }]);
  } finally {
    await client.query("DROP TRIGGER IF EXISTS fail_spec02_t02_update_trigger ON orders_order");
    await client.query("DROP FUNCTION IF EXISTS fail_spec02_t02_update()");
    await client.end();
  }
});
