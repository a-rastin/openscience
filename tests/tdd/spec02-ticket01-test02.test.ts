import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("A failed transaction leaves the durable update pending and redelivery commits the title edit once", async () => {
  const state = readHarnessState();
  const customerId = "820102";
  const reference = "opaque-order-820102";
  const updateId = 200102;
  const initialTitle = "عنوان اولیه 820102";
  const failedTitle = "عنوان ناموفق اول 820102";

  const sendUpdate = async (body: Record<string, unknown>) => {
    const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${state.botApiToken}`,
        "Content-Type": "application/json",
        "X-Telegram-Sender-Id": customerId,
        "Idempotency-Key": `retry-${body.update_id ?? "read"}`,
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
      CREATE OR REPLACE FUNCTION fail_spec02_t01_update() RETURNS trigger AS $$
      BEGIN
        IF NEW.title = '${failedTitle}' THEN
          RAISE EXCEPTION 'injected transaction failure';
        END IF;
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql
    `);
    await client.query(
      "CREATE TRIGGER fail_spec02_t01_update_trigger BEFORE UPDATE ON orders_order FOR EACH ROW EXECUTE FUNCTION fail_spec02_t01_update()",
    );

    const failed = await sendUpdate({
      update_id: updateId,
      kind: "callback",
      text: `edit_title:${reference}:1`,
      title: failedTitle,
    });
    expect(failed.status).toBe(503);
    expect(failed.body).toEqual({
      reason: "temporary_failure",
      action: "retry_with_same_request",
    });

    const pending = await client.query(
      "SELECT update_id, result, completed_at FROM access_updateinbox WHERE update_id = $1",
      [updateId],
    );
    expect(pending.rows).toHaveLength(1);
    expect(String(pending.rows[0].update_id)).toBe(String(updateId));
    expect(pending.rows[0].result).toBeNull();
    expect(pending.rows[0].completed_at).toBeNull();

    const unchanged = await client.query(
      "SELECT title, version FROM orders_order WHERE reference = $1",
      [reference],
    );
    expect(unchanged.rows).toEqual([{ title: initialTitle, version: 1 }]);

    await client.query("DROP TRIGGER fail_spec02_t01_update_trigger ON orders_order");
    await client.query("DROP FUNCTION fail_spec02_t01_update()");

    const retried = await sendUpdate({
      update_id: updateId,
      kind: "callback",
      text: `edit_title:${reference}:1`,
      title: failedTitle,
    });
    expect(retried.status).toBe(200);
    expect(retried.body).toMatchObject({
      order: { reference, title: failedTitle, version: 2 },
    });

    const replay = await sendUpdate({
      update_id: updateId,
      kind: "callback",
      text: `edit_title:${reference}:1`,
      title: failedTitle,
    });
    expect(replay.status).toBe(200);
    expect(replay.body).toEqual(retried.body);

    const stored = await client.query(
      "SELECT title, version FROM orders_order WHERE reference = $1",
      [reference],
    );
    expect(stored.rows).toEqual([{ title: failedTitle, version: 2 }]);

    const completed = await client.query(
      "SELECT update_id, result, completed_at FROM access_updateinbox WHERE update_id = $1",
      [updateId],
    );
    expect(completed.rows).toHaveLength(1);
    expect(completed.rows[0].result).toMatchObject({
      order: { reference, title: failedTitle, version: 2 },
    });
    expect(completed.rows[0].completed_at).not.toBeNull();
  } finally {
    await client.query("DROP TRIGGER IF EXISTS fail_spec02_t01_update_trigger ON orders_order");
    await client.query("DROP FUNCTION IF EXISTS fail_spec02_t01_update()");
    await client.end();
  }
});
