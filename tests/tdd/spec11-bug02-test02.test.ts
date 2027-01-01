import pg from "pg";
import { expect, test } from "vitest";
import { runOutbox } from "../harness/outbox";
import { readHarnessState } from "../harness/state";

test("Worker skips stale policy-version work before sending while current policy work delivers", async () => {
  const state = readHarnessState();
  const customerId = "110904";
  const now = "2027-01-01T10:00:00Z";
  const staleText = "پیام منقضی ۱۱۰۹۰۴";
  const currentText = "پیام جاری ۱۱۰۹۰۴";
  const client = new pg.Client({ ...state.database });
  await client.connect();
  const control = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${state.telegramApiBaseUrl}${path}`, {
      method,
      headers: { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    expect(response.status).toBe(200);
    return response.json();
  };
  try {
    await control("PUT", "/__control", {});
    const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${state.botApiToken}`,
        "Content-Type": "application/json",
        "X-Telegram-Sender-Id": customerId,
      },
      body: JSON.stringify({
        display_name: `مشتری ${customerId}`,
        chat_type: "private",
        kind: "message",
        text: "/start",
      }),
    });
    expect(response.status).toBe(200);
    const customer = (
      await client.query(
        "SELECT id::int AS id FROM access_customer WHERE telegram_id = $1",
        [customerId],
      )
    ).rows[0];
    await client.query(
      "UPDATE outbox_notificationpolicy SET version = 2 WHERE id = 1",
    );
    const insertWork = async (
      effectKey: string,
      version: number,
      text: string,
    ) => {
      const inserted = await client.query(
        `INSERT INTO outbox_outboxwork
           (work_type, status, effect_key, target_version, payload,
            attempt_count, verification_attempt_count, next_retry_at,
            failure_reason, created_at)
         VALUES ('notification', 'pending', $1, $2, $3::jsonb, 0, 0, $4,
                 '', NOW())
         RETURNING id::int AS id`,
        [
          effectKey,
          version,
          JSON.stringify({
            policy_version: version,
            customer_id: customer.id,
            telegram_id: Number(customerId),
            text,
            optional: true,
          }),
          now,
        ],
      );
      return inserted.rows[0].id as number;
    };
    const staleId = await insertWork(
      `notification:policy:1:${customer.id}`,
      1,
      staleText,
    );
    const currentId = await insertWork(
      `notification:policy:2:${customer.id}`,
      2,
      currentText,
    );
    await control("PUT", "/__control/clock", { now });
    await control("PUT", "/__control/telegram", {
      mode: "success",
      clearMessages: true,
    });

    const staleRun = await runOutbox(["worker", "--work-id", String(staleId)]);
    expect(staleRun.code, staleRun.stderr).toBe(0);
    expect((await control("GET", "/__control")).messages).toEqual([]);
    const stale = (
      await client.query(
        `SELECT status, outcome, completed_at
         FROM outbox_outboxwork WHERE id = $1`,
        [staleId],
      )
    ).rows[0];
    expect(stale.status).toBe("skipped");
    expect(stale.completed_at).not.toBeNull();
    expect(stale.outcome).toEqual({
      state: "skipped",
      reason: "notification_policy_superseded",
    });
    const attempt = (
      await client.query(
        `SELECT outcome, failure_reason
         FROM outbox_notificationattempt WHERE work_id = $1 ORDER BY id DESC LIMIT 1`,
        [staleId],
      )
    ).rows[0];
    expect(attempt).toEqual({
      outcome: "skipped",
      failure_reason: "notification_policy_superseded",
    });

    const currentRun = await runOutbox([
      "worker",
      "--work-id",
      String(currentId),
    ]);
    expect(currentRun.code, currentRun.stderr).toBe(0);
    expect((await control("GET", "/__control")).messages).toEqual([
      { chatId: customerId, text: currentText },
    ]);
    const current = (
      await client.query(
        "SELECT status FROM outbox_outboxwork WHERE id = $1",
        [currentId],
      )
    ).rows[0];
    expect(current.status).toBe("completed");
  } finally {
    await control("PUT", "/__control/clock", { now: null }).catch(() => {});
    await client
      .query(
        "DELETE FROM outbox_outboxwork WHERE effect_key LIKE 'notification:policy:%'",
      )
      .catch(() => {});
    await client
      .query("UPDATE outbox_notificationpolicy SET version = 1 WHERE id = 1")
      .catch(() => {});
    await client.end();
  }
}, 60_000);
