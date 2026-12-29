import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("A title edit commits a notification obligation and retry returns the same pending work ID", async () => {
  const state = readHarnessState();
  const customerId = "830502";
  const reference = "opaque-order-830502";
  const retryKey = "retry-830502-edit";

  const control = await fetch(`${state.telegramApiBaseUrl}/__control`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({}),
  });
  expect(control.status).toBe(200);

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

  expect(
    (await sendUpdate({ kind: "message", text: "/start" })).status,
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
    const customer = await client.query(
      "SELECT id::int AS id FROM access_customer WHERE telegram_id = $1",
      [customerId],
    );
    expect(customer.rows).toHaveLength(1);
    await client.query(
      "INSERT INTO orders_order (customer_id, reference, title, researcher_name, state, offering, version) VALUES ($1, $2, $3, $4, $5, $6, $7)",
      [customer.rows[0].id, reference, "عنوان اولیه 830502", "", "awaiting_review", "thesis_proposal", 4],
    );

    const edit = {
      kind: "callback",
      text: `edit_title:${reference}:4`,
      title: "عنوان ویرایش‌شده 830502",
    };
    const first = await sendUpdate(edit);
    expect(first.status).toBe(200);
    expect(first.body.order).toMatchObject({
      reference,
      title: "عنوان ویرایش‌شده 830502",
      version: 5,
    });
    expect(first.body.pending_work_ids).toHaveLength(1);
    const [workId] = first.body.pending_work_ids;
    expect(Number.isInteger(workId)).toBe(true);

    const rows = await client.query(
      `SELECT id::int AS id, work_type, effect_key, target_version,
              attempt_count, next_retry_at, lease_expires_at, completed_at, payload
       FROM outbox_outboxwork WHERE id = $1`,
      [workId],
    );
    expect(rows.rows).toHaveLength(1);
    expect(rows.rows[0]).toMatchObject({
      id: workId,
      work_type: "notification",
      target_version: 5,
      attempt_count: 0,
      lease_expires_at: null,
      completed_at: null,
      payload: expect.objectContaining({
        customer_id: customer.rows[0].id,
        telegram_id: Number(customerId),
      }),
    });
    expect(rows.rows[0].effect_key).toBeTruthy();
    expect(rows.rows[0].next_retry_at).not.toBeNull();

    const retried = await sendUpdate(edit);
    expect(retried.status).toBe(200);
    expect(retried.body).toEqual(first.body);
    expect(retried.body.pending_work_ids).toEqual([workId]);
    const count = await client.query(
      "SELECT count(*)::int AS count FROM outbox_outboxwork WHERE effect_key = $1",
      [rows.rows[0].effect_key],
    );
    expect(count.rows[0].count).toBe(1);
  } finally {
    await client.query(
      "DELETE FROM outbox_outboxwork WHERE effect_key LIKE '%830502%'",
    );
    await client.end();
  }
}, 30_000);
