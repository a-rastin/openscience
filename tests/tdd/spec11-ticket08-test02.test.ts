import { readFileSync } from "node:fs";
import pg from "pg";
import { expect, test } from "vitest";
import { createManagerSession, fetchAdminPage } from "../harness/admin";
import { runOutbox } from "../harness/outbox";
import { readHarnessState } from "../harness/state";

test("Notification attempt history shows recipient, times, outcomes and safe failure details", async () => {
  const state = readHarnessState();
  const sessionid = await createManagerSession("manager-110802");
  const customerId = "110802";
  const pendingCustomerId = "110803";
  const secretText = "PRIVATE-NOTICE-110802";
  const effectKey = "notification:inspect:110802";
  const now = "2027-01-01T10:00:00Z";
  const next = "2027-01-01T10:00:05Z";
  const client = new pg.Client({ ...state.database });
  await client.connect();
  let workId: number | undefined;
  let pendingWorkId: number | undefined;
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
    const createCustomer = async (senderId: string) => {
      const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${state.botApiToken}`,
          "Content-Type": "application/json",
          "X-Telegram-Sender-Id": senderId,
        },
        body: JSON.stringify({
          display_name: `مشتری ${senderId}`,
          chat_type: "private",
          kind: "message",
          text: "/start",
        }),
      });
      expect(response.status).toBe(200);
    };
    await createCustomer(customerId);
    await createCustomer(pendingCustomerId);
    const customers = await client.query(
      `SELECT id::int AS id, telegram_id::text AS telegram_id
       FROM access_customer WHERE telegram_id = ANY($1::bigint[])`,
      [[customerId, pendingCustomerId]],
    );
    const customer = customers.rows.find(
      (row) => row.telegram_id === customerId,
    );
    const pendingCustomer = customers.rows.find(
      (row) => row.telegram_id === pendingCustomerId,
    );
    expect(customer).toBeDefined();
    expect(pendingCustomer).toBeDefined();
    const inserted = await client.query(
      `INSERT INTO outbox_outboxwork
         (work_type, status, effect_key, target_version, payload,
          attempt_count, verification_attempt_count, next_retry_at,
          failure_reason, created_at)
       VALUES ('notification', 'pending', $1, 1, $2::jsonb, 0, 0, $3,
               '', NOW())
       RETURNING id::int AS id`,
      [
        effectKey,
        JSON.stringify({
          customer_id: customer.id,
          telegram_id: Number(customerId),
          text: secretText,
        }),
        now,
      ],
    );
    workId = inserted.rows[0].id as number;
    const pendingInserted = await client.query(
      `INSERT INTO outbox_outboxwork
         (work_type, status, effect_key, target_version, payload,
          attempt_count, verification_attempt_count, next_retry_at,
          failure_reason, created_at)
       VALUES ('notification', 'pending', $1, 1, $2::jsonb, 0, 0, $3,
               '', NOW())
       RETURNING id::int AS id`,
      [
        "notification:inspect-pending:110803",
        JSON.stringify({
          customer_id: pendingCustomer.id,
          telegram_id: Number(pendingCustomerId),
          text: "PRIVATE-NOTICE-110803",
        }),
        "2027-01-01T11:00:00Z",
      ],
    );
    pendingWorkId = pendingInserted.rows[0].id as number;
    await control("PUT", "/__control/clock", { now });
    await control("PUT", "/__control/telegram", { mode: "server_error" });
    const failedWorker = await runOutbox([
      "worker",
      "--work-id",
      String(workId),
    ]);
    expect(failedWorker.code, failedWorker.stderr).toBe(0);
    expect(failedWorker.stderr).not.toContain(secretText);
    expect(failedWorker.stderr).not.toContain(state.telegramBotToken);
    expect(failedWorker.stderr).not.toContain("PRIVATE-NOTICE-110803");
    const failedRow = (
      await client.query(
        `SELECT status, attempt_count, failure_reason, next_retry_at
         FROM outbox_outboxwork WHERE id = $1`,
        [workId],
      )
    ).rows[0];
    expect(failedRow.status).toBe("pending");
    expect(failedRow.attempt_count).toBe(1);
    expect(failedRow.failure_reason).toBe("telegram_server_error");
    expect(new Date(failedRow.next_retry_at).toISOString()).toBe(next);
    const failureAttempts = await client.query(
      `SELECT recipient_telegram_id::text AS telegram_id, customer_id::int AS customer_id,
              attempted_at, outcome, failure_reason, next_retry_at
       FROM outbox_notificationattempt WHERE work_id = $1`,
      [workId],
    );
    expect(failureAttempts.rows).toHaveLength(1);
    expect(failureAttempts.rows[0]).toMatchObject({
      telegram_id: customerId,
      customer_id: customer.id,
      outcome: "failed",
      failure_reason: "telegram_server_error",
    });
    expect(new Date(failureAttempts.rows[0].attempted_at).toISOString()).toBe(
      now,
    );
    expect(
      new Date(failureAttempts.rows[0].next_retry_at).toISOString(),
    ).toBe(next);

    const listPath = `/admin/outbox/outboxwork/?q=${encodeURIComponent(effectKey)}`;
    const failedPage = await fetchAdminPage(state, listPath, sessionid);
    expect(failedPage.status, failedPage.html.slice(0, 500)).toBe(200);
    const failedHtml = failedPage.html.toLowerCase();
    expect(failedHtml).toContain(customerId);
    expect(failedHtml).toContain("failed");
    expect(failedHtml).toContain("telegram_server_error");
    expect(failedHtml).not.toContain(secretText.toLowerCase());
    expect(failedHtml).not.toContain(state.telegramBotToken.toLowerCase());
    const pendingPage = await fetchAdminPage(
      state,
      `/admin/outbox/outboxwork/?q=${encodeURIComponent("notification:inspect-pending:110803")}`,
      sessionid,
    );
    expect(pendingPage.status, pendingPage.html.slice(0, 500)).toBe(200);
    expect(pendingPage.html.toLowerCase()).toContain(pendingCustomerId);
    expect(pendingPage.html.toLowerCase()).toContain("pending");
    expect(pendingPage.html).not.toContain("PRIVATE-NOTICE-110803");

    await control("PUT", "/__control/clock", { now: next });
    await control("PUT", "/__control/telegram", { mode: "success" });
    const successWorker = await runOutbox([
      "worker",
      "--work-id",
      String(workId),
    ]);
    expect(successWorker.code, successWorker.stderr).toBe(0);
    const completed = (
      await client.query(
        `SELECT status, attempt_count, failure_reason, outcome
         FROM outbox_outboxwork WHERE id = $1`,
        [workId],
      )
    ).rows[0];
    expect(completed.status).toBe("completed");
    expect(completed.attempt_count).toBe(2);
    expect(completed.failure_reason).toBe("");
    expect(completed.outcome.state).toBe("succeeded");
    const allAttempts = await client.query(
      `SELECT recipient_telegram_id::text AS telegram_id, attempted_at,
              outcome, failure_reason, next_retry_at
       FROM outbox_notificationattempt
       WHERE work_id = $1 ORDER BY id`,
      [workId],
    );
    expect(allAttempts.rows.map((row) => row.outcome)).toEqual([
      "failed",
      "succeeded",
    ]);
    expect(
      new Date(allAttempts.rows[1].attempted_at).toISOString(),
    ).toBe(next);
    expect(allAttempts.rows[1].failure_reason).toBe("");
    expect(allAttempts.rows[1].next_retry_at).toBeNull();

    const attemptsPage = await fetchAdminPage(
      state,
      `/admin/outbox/notificationattempt/?q=${encodeURIComponent(effectKey)}`,
      sessionid,
    );
    expect(attemptsPage.status, attemptsPage.html.slice(0, 500)).toBe(200);
    const attemptsHtml = attemptsPage.html.toLowerCase();
    expect(attemptsHtml).toContain("failed");
    expect(attemptsHtml).toContain("succeeded");
    expect(attemptsHtml).toContain("telegram_server_error");
    expect(attemptsHtml).toContain(customerId);
    expect(attemptsHtml).not.toContain(secretText.toLowerCase());
    expect(attemptsHtml).not.toContain(state.telegramBotToken.toLowerCase());

    const completedPage = await fetchAdminPage(state, listPath, sessionid);
    expect(completedPage.status, completedPage.html.slice(0, 500)).toBe(200);
    const completedHtml = completedPage.html.toLowerCase();
    expect(completedHtml).toContain("completed");
    expect(completedHtml).toContain("failed");
    expect(completedHtml).toContain(customerId);
    expect(completedHtml).not.toContain(secretText.toLowerCase());
    expect(completedHtml).not.toContain(state.telegramBotToken.toLowerCase());
    const detailPage = await fetchAdminPage(
      state,
      `/admin/outbox/outboxwork/${workId}/change/`,
      sessionid,
    );
    expect(detailPage.status, detailPage.html.slice(0, 500)).toBe(200);
    const detailHtml = detailPage.html.toLowerCase();
    expect(detailHtml).toContain("telegram_server_error");
    expect(detailHtml).toContain("succeeded");
    expect(detailHtml).toContain("failed");
    expect(detailHtml).not.toContain(secretText.toLowerCase());
    expect(detailHtml).not.toContain(state.telegramBotToken.toLowerCase());
    const log = readFileSync(state.logFile, "utf8");
    expect(log).not.toContain(secretText);
    expect(log).not.toContain(state.telegramBotToken);
    expect(log).not.toContain("PRIVATE-NOTICE-110803");
  } finally {
    await control("PUT", "/__control/clock", { now: null }).catch(() => {});
    await control("PUT", "/__control/telegram", { mode: "success" }).catch(
      () => {},
    );
    if (workId !== undefined) {
      await client
        .query("DELETE FROM outbox_notificationattempt WHERE work_id = $1", [
          workId,
        ])
        .catch(() => {});
      await client
        .query("DELETE FROM outbox_outboxwork WHERE id = $1", [workId])
        .catch(() => {});
    }
    if (pendingWorkId !== undefined) {
      await client
        .query("DELETE FROM outbox_outboxwork WHERE id = $1", [pendingWorkId])
        .catch(() => {});
    }
    await client.end();
  }
}, 45_000);
