import pg from "pg";
import { expect, test } from "vitest";
import { runOutbox } from "../harness/outbox";
import { readHarnessState } from "../harness/state";

test("Attempt-limit exhaustion stops automatic dispatch and shows the safe failure in Unfold", async () => {
  const state = readHarnessState();
  const customerId = "840703";
  const reference = "opaque-order-840703";
  const effectKey = "notification:840703";
  const fixedNow = "2027-01-01T12:00:00Z";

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
      "Idempotency-Key": "start-840703",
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
        "عنوان اولیه 840703",
        "",
        "awaiting_review",
        "thesis_proposal",
        1,
      ],
    );
    await client.query(
      "UPDATE outbox_outboxwork SET completed_at = NOW() WHERE completed_at IS NULL AND effect_key NOT LIKE '%840703%'",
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
      "عنوان اطلاع 840703",
      "--payload",
      JSON.stringify({
        telegram_id: Number(customerId),
        text: "PRIVATE-NOTIFICATION-TEXT-840703",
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
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      await clearQueue();
      expect((await dispatch()).code).toBe(0);
      const worker = await runOutbox(["worker", "--work-id", String(workId)]);
      expect(worker.code, worker.stderr).toBe(0);
      const row = await client.query(
        "SELECT status, attempt_count, next_retry_at FROM outbox_outboxwork WHERE id = $1",
        [workId],
      );
      expect(row.rows[0].attempt_count).toBe(attempt);
      if (attempt < 3) {
        expect(row.rows[0].status).toBe("pending");
        expect(
          (
            await setClock(
              new Date(row.rows[0].next_retry_at).toISOString(),
            )
          ).status,
        ).toBe(200);
      }
    }

    const telegram = await controlState();
    expect(telegram.messages).toHaveLength(0);
    const exhausted = await client.query(
      `SELECT status, attempt_count, failure_reason, completed_at, lease_expires_at, claim_token
       FROM outbox_outboxwork WHERE id = $1`,
      [workId],
    );
    expect(exhausted.rows[0]).toMatchObject({
      status: "exhausted",
      attempt_count: 3,
      failure_reason: "telegram_server_error",
      completed_at: null,
      lease_expires_at: null,
      claim_token: null,
    });

    await clearQueue();
    expect((await setClock("2027-01-01T18:00:00Z")).status).toBe(200);
    expect((await dispatch()).code).toBe(0);
    const afterLimit = await controlState();
    expect(afterLimit.queue).toEqual([]);
    const lateWorker = await runOutbox(["worker", "--work-id", String(workId)]);
    expect(lateWorker.code, lateWorker.stderr).toBe(0);
    const afterLate = await controlState();
    expect(afterLate.messages).toHaveLength(0);

    const manager = await runOutbox([
      "manager-session",
      "--username",
      "manager-840703",
    ]);
    expect(manager.code, manager.stderr).toBe(0);
    const { sessionid } = JSON.parse(manager.stdout) as { sessionid: string };
    const workList = await fetch(
      `${state.baseUrl}/admin/outbox/outboxwork/?q=${encodeURIComponent("840703")}`,
      { headers: { Cookie: `sessionid=${sessionid}` } },
    );
    const html = await workList.text();
    expect(workList.status, html.slice(0, 500)).toBe(200);
    expect(html).toContain(effectKey);
    expect(html).toContain(reference);
    expect(html).toContain("telegram_server_error");
    expect(html.toLowerCase()).toContain("unfold");
    expect(html).not.toContain("PRIVATE-NOTIFICATION-TEXT-840703");
    expect(html).not.toContain(state.telegramBotToken);
  } finally {
    await client.query(
      "DELETE FROM outbox_outboxwork WHERE effect_key LIKE '%840703%'",
    );
    await client.end();
    await setTelegram({ mode: "success" });
    await setClock(null);
  }
}, 30_000);
