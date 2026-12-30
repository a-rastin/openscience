import pg from "pg";
import { expect, test } from "vitest";
import { runOutbox } from "../harness/outbox";
import { readHarnessState } from "../harness/state";

test("Telegram retry delay holds dispatch at 29 seconds and makes the effect eligible at 30 seconds", async () => {
  const state = readHarnessState();
  const customerId = "840701";
  const reference = "opaque-order-840701";
  const effectKey = "notification:840701";
  const fixedNow = "2027-01-01T10:00:00Z";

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
      "Idempotency-Key": "start-840701",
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
        "عنوان اولیه 840701",
        "",
        "awaiting_review",
        "thesis_proposal",
        1,
      ],
    );
    await client.query(
      "UPDATE outbox_outboxwork SET completed_at = NOW() WHERE completed_at IS NULL AND effect_key NOT LIKE '%840701%'",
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
      "عنوان اطلاع 840701",
      "--payload",
      JSON.stringify({
        telegram_id: Number(customerId),
        text: "پیام اطلاع 840701",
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

    expect((await setTelegram({ mode: "rate_limit", retryAfter: 30 })).status).toBe(200);
    expect((await dispatch()).code).toBe(0);
    const worker = await runOutbox(["worker", "--work-id", String(workId)]);
    expect(worker.code, worker.stderr).toBe(0);
    let telegram = await controlState();
    expect(telegram.messages).toHaveLength(0);

    let row = await client.query(
      `SELECT status, attempt_count, next_retry_at, lease_expires_at, claim_token, completed_at
       FROM outbox_outboxwork WHERE id = $1`,
      [workId],
    );
    expect(row.rows[0].status).toBe("pending");
    expect(row.rows[0].attempt_count).toBe(1);
    expect(new Date(row.rows[0].next_retry_at).toISOString()).toBe(
      "2027-01-01T10:00:30.000Z",
    );
    expect(row.rows[0].lease_expires_at).toBeNull();
    expect(row.rows[0].claim_token).toBeNull();
    expect(row.rows[0].completed_at).toBeNull();

    await clearQueue();
    expect((await setClock("2027-01-01T10:00:29Z")).status).toBe(200);
    const tooEarly = await dispatch();
    expect(tooEarly.code, tooEarly.stderr).toBe(0);
    telegram = await controlState();
    expect(telegram.queue).toEqual([]);

    expect((await setClock("2027-01-01T10:00:30Z")).status).toBe(200);
    const due = await dispatch();
    expect(due.code, due.stderr).toBe(0);
    telegram = await controlState();
    expect(telegram.queue).toEqual([{ work_id: workId }]);

    expect((await setTelegram({ mode: "success" })).status).toBe(200);
    const retryWorker = await runOutbox(["worker", "--work-id", String(workId)]);
    expect(retryWorker.code, retryWorker.stderr).toBe(0);
    telegram = await controlState();
    expect(telegram.messages).toHaveLength(1);
    row = await client.query(
      `SELECT status, attempt_count, completed_at
       FROM outbox_outboxwork WHERE id = $1`,
      [workId],
    );
    expect(row.rows[0].status).toBe("completed");
    expect(row.rows[0].attempt_count).toBe(2);
    expect(new Date(row.rows[0].completed_at).toISOString()).toBe(
      "2027-01-01T10:00:30.000Z",
    );
  } finally {
    await client.query(
      "DELETE FROM outbox_outboxwork WHERE effect_key LIKE '%840701%'",
    );
    await client.end();
    await setTelegram({ mode: "success", retryAfter: 30 });
    await setClock(null);
  }
}, 30_000);
