import pg from "pg";
import { expect, test } from "vitest";
import { runOutbox } from "../harness/outbox";
import { readHarnessState } from "../harness/state";

test("Successive temporary failures increase retry delay across restarts and a later success stops retries", async () => {
  const state = readHarnessState();
  const customerId = "840702";
  const reference = "opaque-order-840702";
  const effectKey = "notification:840702";
  const fixedNow = "2027-01-01T11:00:00Z";

  const control = await fetch(`${state.telegramApiBaseUrl}/__control`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({}),
  });
  expect(control.status).toBe(200);
  const setClock = (now: unknown) =>
    fetch(`${state.telegramApiBaseUrl}/__control/clock`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ now }),
    });
  const setTelegram = (body: Record<string, unknown>) =>
    fetch(`${state.telegramApiBaseUrl}/__control/telegram`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  const controlState = async () =>
    (await fetch(`${state.telegramApiBaseUrl}/__control`)).json();
  expect((await setClock(fixedNow)).status).toBe(200);

  const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${state.botApiToken}`,
      "Content-Type": "application/json",
      "X-Telegram-Sender-Id": customerId,
      "Idempotency-Key": "start-840702",
    },
    body: JSON.stringify({
      display_name: `مشتری ${customerId}`,
      chat_type: "private",
      kind: "message",
      text: "/start",
    }),
  });
  expect(response.status).toBe(200);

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
      [
        customer.rows[0].id,
        reference,
        "عنوان اولیه 840702",
        "",
        "awaiting_review",
        "thesis_proposal",
        1,
      ],
    );
    await client.query(
      "UPDATE outbox_outboxwork SET completed_at = NOW() WHERE completed_at IS NULL AND effect_key NOT LIKE '%840702%'",
    );

    const example = await runOutbox([
      "example",
      "--work-type",
      "notification",
      "--effect-key",
      effectKey,
      "--target-version",
      "2",
      "--order-reference",
      reference,
      "--new-title",
      "عنوان اطلاع 840702",
      "--payload",
      JSON.stringify({
        telegram_id: Number(customerId),
        text: "پیام خطای موقت 840702",
      }),
    ]);
    expect(example.code, example.stderr).toBe(0);
    const workId = JSON.parse(example.stdout).work_id as number;

    const queueUrl = `${state.telegramApiBaseUrl}/__valkey/enqueue`;
    const dispatch = () =>
      runOutbox(["dispatch", "--queue-url", queueUrl, "--lease-seconds", "60"]);
    const clearQueue = () =>
      fetch(`${state.telegramApiBaseUrl}/__control/queue`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ clear: true }),
      });

    expect((await setTelegram({ mode: "server_error" })).status).toBe(200);
    expect((await dispatch()).code).toBe(0);
    const firstWorker = await runOutbox(["worker", "--work-id", String(workId)]);
    expect(firstWorker.code, firstWorker.stderr).toBe(0);
    let telegram = await controlState();
    expect(telegram.messages).toHaveLength(0);

    let row = await client.query(
      "SELECT status, attempt_count, next_retry_at FROM outbox_outboxwork WHERE id = $1",
      [workId],
    );
    expect(row.rows[0].status).toBe("pending");
    expect(row.rows[0].attempt_count).toBe(1);
    const firstDue = new Date(row.rows[0].next_retry_at).getTime();
    const firstDelay = firstDue - new Date(fixedNow).getTime();
    expect(firstDelay).toBeGreaterThan(0);

    await clearQueue();
    expect((await setClock(new Date(firstDue).toISOString())).status).toBe(200);
    expect((await dispatch()).code).toBe(0);
    const secondWorker = await runOutbox(["worker", "--work-id", String(workId)]);
    expect(secondWorker.code, secondWorker.stderr).toBe(0);
    telegram = await controlState();
    expect(telegram.messages).toHaveLength(0);

    row = await client.query(
      "SELECT status, attempt_count, next_retry_at FROM outbox_outboxwork WHERE id = $1",
      [workId],
    );
    expect(row.rows[0].status).toBe("pending");
    expect(row.rows[0].attempt_count).toBe(2);
    const secondDue = new Date(row.rows[0].next_retry_at).getTime();
    const secondDelay = secondDue - firstDue;
    expect(secondDelay).toBeGreaterThan(firstDelay);

    await clearQueue();
    expect((await setClock(new Date(secondDue).toISOString())).status).toBe(200);
    expect((await setTelegram({ mode: "success" })).status).toBe(200);
    expect((await dispatch()).code).toBe(0);
    const successWorker = await runOutbox(["worker", "--work-id", String(workId)]);
    expect(successWorker.code, successWorker.stderr).toBe(0);
    telegram = await controlState();
    expect(telegram.messages).toHaveLength(1);

    row = await client.query(
      `SELECT status, attempt_count, outcome, completed_at
       FROM outbox_outboxwork WHERE id = $1`,
      [workId],
    );
    expect(row.rows[0].status).toBe("completed");
    expect(row.rows[0].attempt_count).toBe(3);
    expect(row.rows[0].outcome).toMatchObject({
      state: "succeeded",
      action: "send_message",
    });
    expect(new Date(row.rows[0].completed_at).toISOString()).toBe(
      new Date(secondDue).toISOString(),
    );

    await clearQueue();
    expect((await setClock("2027-01-01T12:00:00Z")).status).toBe(200);
    expect((await dispatch()).code).toBe(0);
    telegram = await controlState();
    expect(telegram.queue).toEqual([]);
    const replayWorker = await runOutbox(["worker", "--work-id", String(workId)]);
    expect(replayWorker.code, replayWorker.stderr).toBe(0);
    telegram = await controlState();
    expect(telegram.messages).toHaveLength(1);
  } finally {
    await client.query(
      "DELETE FROM outbox_outboxwork WHERE effect_key LIKE '%840702%'",
    );
    await client.end();
    await setTelegram({ mode: "success" });
    await setClock(null);
  }
}, 30_000);
