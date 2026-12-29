import pg from "pg";
import { expect, test } from "vitest";
import { runOutbox } from "../harness/outbox";
import { readHarnessState } from "../harness/state";

test("Committed work survives a Valkey outage and dispatches after recovery without repeating the request", async () => {
  const state = readHarnessState();
  const customerId = "830503";
  const reference = "opaque-order-830503";
  const retryKey = "retry-830503-edit";
  const fixedNow = "2026-12-30T11:00:00Z";

  const control = await fetch(`${state.telegramApiBaseUrl}/__control`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({}),
  });
  expect(control.status).toBe(200);
  await fetch(`${state.telegramApiBaseUrl}/__control/clock`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ now: fixedNow }),
  });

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
    await client.query(
      "INSERT INTO orders_order (customer_id, reference, title, researcher_name, state, offering, version) VALUES ($1, $2, $3, $4, $5, $6, $7)",
      [customer.rows[0].id, reference, "عنوان اولیه 830503", "", "awaiting_review", "thesis_proposal", 4],
    );
    const edit = await sendUpdate({
      kind: "callback",
      text: `edit_title:${reference}:4`,
      title: "عنوان ویرایش‌شده 830503",
    });
    expect(edit.status).toBe(200);
    const [workId] = edit.body.pending_work_ids;
    expect(Number.isInteger(workId)).toBe(true);
    await client.query(
      "UPDATE outbox_outboxwork SET completed_at = NOW() WHERE completed_at IS NULL AND effect_key NOT LIKE '%830503%'",
    );

    await fetch(`${state.telegramApiBaseUrl}/__control/queue`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ unavailable: true }),
    });
    const queueUrl = `${state.telegramApiBaseUrl}/__valkey/enqueue`;
    const failed = await runOutbox([
      "dispatch",
      "--queue-url",
      queueUrl,
      "--lease-seconds",
      "60",
    ]);
    expect(failed.code).not.toBe(0);

    const afterOutage = await client.query(
      `SELECT title, version FROM orders_order WHERE reference = $1`,
      [reference],
    );
    expect(afterOutage.rows).toEqual([
      { title: "عنوان ویرایش‌شده 830503", version: 5 },
    ]);
    const pending = await client.query(
      `SELECT completed_at, lease_expires_at
       FROM outbox_outboxwork WHERE id = $1`,
      [workId],
    );
    expect(pending.rows).toEqual([
      { completed_at: null, lease_expires_at: null },
    ]);
    const queueBeforeRecovery = await (
      await fetch(`${state.telegramApiBaseUrl}/__control`)
    ).json();
    expect(queueBeforeRecovery.queue).toEqual([]);

    await fetch(`${state.telegramApiBaseUrl}/__control/queue`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ unavailable: false }),
    });
    const recovered = await runOutbox([
      "dispatch",
      "--queue-url",
      queueUrl,
      "--lease-seconds",
      "60",
    ]);
    expect(recovered.code, recovered.stderr).toBe(0);
    const queueAfterRecovery = await (
      await fetch(`${state.telegramApiBaseUrl}/__control`)
    ).json();
    expect(queueAfterRecovery.queue).toEqual([{ work_id: workId }]);

    const leased = await client.query(
      `SELECT completed_at, lease_expires_at
       FROM outbox_outboxwork WHERE id = $1`,
      [workId],
    );
    expect(leased.rows[0].completed_at).toBeNull();
    expect(new Date(leased.rows[0].lease_expires_at).toISOString()).toBe(
      "2026-12-30T11:01:00.000Z",
    );
    const stored = await client.query(
      `SELECT title, version FROM orders_order WHERE reference = $1`,
      [reference],
    );
    expect(stored.rows).toEqual([
      { title: "عنوان ویرایش‌شده 830503", version: 5 },
    ]);
    const workCount = await client.query(
      "SELECT count(*)::int AS count FROM outbox_outboxwork WHERE effect_key = (SELECT effect_key FROM outbox_outboxwork WHERE id = $1)",
      [workId],
    );
    expect(workCount.rows[0].count).toBe(1);
  } finally {
    await client.query(
      "DELETE FROM outbox_outboxwork WHERE effect_key LIKE '%830503%'",
    );
    await client.end();
    await fetch(`${state.telegramApiBaseUrl}/__control/clock`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ now: null }),
    });
  }
}, 30_000);
