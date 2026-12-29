import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Redelivering an update after a lost response returns the recorded title edit result without applying it twice", async () => {
  const state = readHarnessState();
  const customerId = "820101";
  const reference = "opaque-order-820101";
  const updateId = 200101;
  const initialTitle = "عنوان اولیه 820101";
  const editedTitle = "عنوان ویرایش‌شده 820101";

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

    const edit = {
      update_id: updateId,
      kind: "callback",
      text: `edit_title:${reference}:1`,
      title: editedTitle,
    };
    const first = await sendUpdate(edit);
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({
      order: { reference, title: editedTitle, version: 2 },
    });

    const redelivered = await sendUpdate(edit);
    expect(redelivered.status).toBe(200);
    expect(redelivered.body).toEqual(first.body);

    const stored = await client.query(
      "SELECT title, version FROM orders_order WHERE reference = $1",
      [reference],
    );
    expect(stored.rows).toEqual([{ title: editedTitle, version: 2 }]);

    const inbox = await client.query(
      "SELECT update_id, result, completed_at FROM access_updateinbox WHERE update_id = $1",
      [updateId],
    );
    expect(inbox.rows).toHaveLength(1);
    expect(String(inbox.rows[0].update_id)).toBe(String(updateId));
    expect(inbox.rows[0].result).toMatchObject({
      order: { reference, title: editedTitle, version: 2 },
    });
    expect(inbox.rows[0].completed_at).not.toBeNull();
  } finally {
    await client.end();
  }
});
