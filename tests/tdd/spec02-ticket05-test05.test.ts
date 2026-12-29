import pg from "pg";
import { expect, test } from "vitest";
import { runOutbox } from "../harness/outbox";
import { readHarnessState } from "../harness/state";

test("A worker loads the committed notification and sends it through Telegram while the caller returns without waiting", async () => {
  const state = readHarnessState();
  const customerId = "830505";
  const reference = "opaque-order-830505";
  const retryKey = "retry-830505-edit";
  const fixedNow = "2026-12-30T13:00:00Z";
  const sendDelayMs = 800;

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
  await fetch(`${state.telegramApiBaseUrl}/__control/telegram`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ sendDelayMs }),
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
      [customer.rows[0].id, reference, "عنوان اولیه 830505", "", "awaiting_review", "thesis_proposal", 4],
    );

    const started = Date.now();
    const edit = await sendUpdate({
      kind: "callback",
      text: `edit_title:${reference}:4`,
      title: "عنوان ویرایش‌شده 830505",
    });
    const elapsed = Date.now() - started;
    expect(edit.status).toBe(200);
    expect(elapsed).toBeLessThan(sendDelayMs);
    const [workId] = edit.body.pending_work_ids;
    expect(Number.isInteger(workId)).toBe(true);

    const afterCaller = await (
      await fetch(`${state.telegramApiBaseUrl}/__control`)
    ).json();
    expect(afterCaller.messages).toEqual([]);
    await client.query(
      "UPDATE outbox_outboxwork SET completed_at = $1 WHERE completed_at IS NULL AND effect_key NOT LIKE '%830505%'",
      [fixedNow],
    );

    const dispatch = await runOutbox([
      "dispatch",
      "--queue-url",
      `${state.telegramApiBaseUrl}/__valkey/enqueue`,
      "--lease-seconds",
      "60",
    ]);
    expect(dispatch.code, dispatch.stderr).toBe(0);
    const afterDispatch = await (
      await fetch(`${state.telegramApiBaseUrl}/__control`)
    ).json();
    expect(afterDispatch.queue).toEqual([{ work_id: workId }]);
    expect(afterDispatch.messages).toEqual([]);

    const worker = await runOutbox(["worker", "--work-id", String(workId)]);
    expect(worker.code, worker.stderr).toBe(0);
    const messages = await (
      await fetch(`${state.telegramApiBaseUrl}/__control`)
    ).json();
    expect(messages.messages).toHaveLength(1);
    expect(messages.messages[0].chatId).toBe(customerId);
    expect(messages.messages[0].text).toContain("عنوان ویرایش‌شده 830505");

    const stored = await client.query(
      `SELECT attempt_count, completed_at, lease_expires_at
       FROM outbox_outboxwork WHERE id = $1`,
      [workId],
    );
    expect(stored.rows[0].attempt_count).toBe(1);
    expect(new Date(stored.rows[0].completed_at).toISOString()).toBe(
      new Date(fixedNow).toISOString(),
    );
    expect(stored.rows[0].lease_expires_at).toBeNull();
  } finally {
    await client.query(
      "DELETE FROM outbox_outboxwork WHERE effect_key LIKE '%830505%'",
    );
    await client.end();
    await fetch(`${state.telegramApiBaseUrl}/__control/telegram`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sendDelayMs: 0 }),
    });
    await fetch(`${state.telegramApiBaseUrl}/__control/clock`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ now: null }),
    });
  }
}, 30_000);
