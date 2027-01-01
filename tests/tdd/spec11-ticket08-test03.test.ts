import pg from "pg";
import { expect, test } from "vitest";
import {
  createManagerSession,
  fetchAdminPage,
  postAdminForm,
} from "../harness/admin";
import { runOutbox } from "../harness/outbox";
import { readHarnessState } from "../harness/state";

test("Transient failure respects retry delay, exhaustion is visible and manual retry retains failure and success outcomes without changing policy", async () => {
  const state = readHarnessState();
  const sessionid = await createManagerSession("manager-110804");
  const customerId = "110804";
  const secretText = "PRIVATE-RETRY-110804";
  const delayedKey = "notification:delay:110804";
  const exhaustedKey = "notification:exhaust:110804";
  const now = "2027-01-01T10:00:00Z";
  const client = new pg.Client({ ...state.database });
  await client.connect();
  const workIds: number[] = [];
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
    const policyBefore = (
      await client.query(
        `SELECT message, scheduled_at, readiness_enabled, readiness_recipient,
                version
         FROM outbox_notificationpolicy WHERE id = 1`,
      )
    ).rows[0];
    const policyRecipientsBefore = await client.query(
      "SELECT customer_id::int AS id FROM outbox_notificationpolicy_recipients WHERE notificationpolicy_id = 1 ORDER BY customer_id",
    );
    const insertWork = async (effectKey: string) => {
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
      workIds.push(inserted.rows[0].id as number);
      return inserted.rows[0].id as number;
    };
    const delayedWorkId = await insertWork(delayedKey);
    await control("PUT", "/__control/clock", { now });
    await control("PUT", "/__control/telegram", {
      mode: "rate_limit",
      retryAfter: 30,
    });
    const failedDelay = await runOutbox([
      "worker",
      "--work-id",
      String(delayedWorkId),
    ]);
    expect(failedDelay.code, failedDelay.stderr).toBe(0);
    const delayedRow = (
      await client.query(
        `SELECT status, attempt_count, failure_reason, next_retry_at
         FROM outbox_outboxwork WHERE id = $1`,
        [delayedWorkId],
      )
    ).rows[0];
    expect(delayedRow).toMatchObject({
      status: "pending",
      attempt_count: 1,
      failure_reason: "telegram_retry_after",
    });
    expect(new Date(delayedRow.next_retry_at).toISOString()).toBe(
      "2027-01-01T10:00:30.000Z",
    );
    await control("PUT", "/__control/clock", {
      now: "2027-01-01T10:00:29Z",
    });
    await control("PUT", "/__control/telegram", { mode: "success" });
    const tooEarly = await runOutbox([
      "worker",
      "--work-id",
      String(delayedWorkId),
    ]);
    expect(tooEarly.code, tooEarly.stderr).toBe(0);
    expect((await control("GET", "/__control")).messages).toEqual([]);
    const waitingRow = (
      await client.query(
        `SELECT status, attempt_count, failure_reason, next_retry_at
         FROM outbox_outboxwork WHERE id = $1`,
        [delayedWorkId],
      )
    ).rows[0];
    expect(waitingRow).toEqual(delayedRow);
    await control("PUT", "/__control/clock", {
      now: "2027-01-01T10:00:30Z",
    });
    const delivered = await runOutbox([
      "worker",
      "--work-id",
      String(delayedWorkId),
    ]);
    expect(delivered.code, delivered.stderr).toBe(0);
    expect((await control("GET", "/__control")).messages).toEqual([
      { chatId: customerId, text: secretText },
    ]);
    const completedRow = (
      await client.query(
        `SELECT status, attempt_count, failure_reason, outcome
         FROM outbox_outboxwork WHERE id = $1`,
        [delayedWorkId],
      )
    ).rows[0];
    expect(completedRow.status).toBe("completed");
    expect(completedRow.attempt_count).toBe(2);
    expect(completedRow.failure_reason).toBe("");
    expect(completedRow.outcome.state).toBe("succeeded");
    const delayedAttempts = await client.query(
      `SELECT outcome, failure_reason, next_retry_at
       FROM outbox_notificationattempt
       WHERE work_id = $1 ORDER BY id`,
      [delayedWorkId],
    );
    expect(delayedAttempts.rows.map((row) => row.outcome)).toEqual([
      "failed",
      "succeeded",
    ]);
    expect(delayedAttempts.rows[0].failure_reason).toBe(
      "telegram_retry_after",
    );
    expect(
      new Date(delayedAttempts.rows[0].next_retry_at).toISOString(),
    ).toBe("2027-01-01T10:00:30.000Z");
    expect(delayedAttempts.rows[1].next_retry_at).toBeNull();

    const exhaustedWorkId = await insertWork(exhaustedKey);
    await control("PUT", "/__control/clock", { now });
    await control("PUT", "/__control/telegram", { mode: "server_error" });
    let attemptNow = now;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      await control("PUT", "/__control/clock", { now: attemptNow });
      const worker = await runOutbox([
        "worker",
        "--work-id",
        String(exhaustedWorkId),
      ]);
      expect(worker.code, worker.stderr).toBe(0);
      const row = (
        await client.query(
          `SELECT status, attempt_count, next_retry_at
           FROM outbox_outboxwork WHERE id = $1`,
          [exhaustedWorkId],
        )
      ).rows[0];
      expect(row.attempt_count).toBe(attempt);
      if (attempt < 3) {
        expect(row.status).toBe("pending");
        attemptNow = new Date(row.next_retry_at).toISOString();
      }
    }
    const exhausted = (
      await client.query(
        `SELECT status, attempt_count, failure_reason, outcome, completed_at
         FROM outbox_outboxwork WHERE id = $1`,
        [exhaustedWorkId],
      )
    ).rows[0];
    expect(exhausted).toEqual({
      status: "exhausted",
      attempt_count: 3,
      failure_reason: "telegram_server_error",
      outcome: null,
      completed_at: null,
    });
    const exhaustedAttempts = await client.query(
      `SELECT outcome, next_retry_at
       FROM outbox_notificationattempt
       WHERE work_id = $1 ORDER BY id`,
      [exhaustedWorkId],
    );
    expect(exhaustedAttempts.rows).toHaveLength(3);
    expect(exhaustedAttempts.rows.map((row) => row.outcome)).toEqual([
      "failed",
      "failed",
      "failed",
    ]);
    expect(
      exhaustedAttempts.rows.slice(0, -1).every((row) => row.next_retry_at !== null),
    ).toBe(true);
    expect(exhaustedAttempts.rows.at(-1)?.next_retry_at).toBeNull();

    const retryPath = `/admin/outbox/outboxwork/${exhaustedWorkId}/retry-notification/`;
    const listPath = `/admin/outbox/outboxwork/?q=${encodeURIComponent(exhaustedKey)}`;
    const exhaustedPage = await fetchAdminPage(state, listPath, sessionid);
    expect(exhaustedPage.status, exhaustedPage.html.slice(0, 500)).toBe(200);
    const exhaustedHtml = exhaustedPage.html.toLowerCase();
    expect(exhaustedHtml).toContain("exhausted");
    expect(exhaustedHtml).toContain("telegram_server_error");
    expect(exhaustedHtml).toContain(customerId);
    expect(exhaustedHtml).not.toContain(secretText.toLowerCase());
    expect(exhaustedPage.html).toContain(retryPath);
    const retryPage = await fetchAdminPage(state, retryPath, sessionid);
    expect(retryPage.status, retryPage.html.slice(0, 500)).toBe(200);
    const retried = await postAdminForm(state, retryPath, sessionid, retryPage, {
      correlation_key: "manual-retry-exhausted-110804",
      reason: "Recover exhausted notification",
    });
    expect(retried.status, retried.html.slice(0, 500)).toBe(302);
    const retriedRow = (
      await client.query(
        `SELECT id::int AS id, status, attempt_count, failure_reason,
                effect_key, outcome, next_retry_at
         FROM outbox_outboxwork WHERE effect_key = $1`,
        [exhaustedKey],
      )
    ).rows;
    expect(retriedRow).toHaveLength(1);
    expect(retriedRow[0]).toMatchObject({
      id: exhaustedWorkId,
      status: "pending",
      attempt_count: 3,
      failure_reason: "",
      effect_key: exhaustedKey,
      outcome: null,
    });
    const policyAfterRetry = (
      await client.query(
        `SELECT message, scheduled_at, readiness_enabled, readiness_recipient,
                version
         FROM outbox_notificationpolicy WHERE id = 1`,
      )
    ).rows[0];
    expect(policyAfterRetry).toEqual(policyBefore);
    expect(
      (
        await client.query(
          "SELECT customer_id::int AS id FROM outbox_notificationpolicy_recipients WHERE notificationpolicy_id = 1 ORDER BY customer_id",
        )
      ).rows,
    ).toEqual(policyRecipientsBefore.rows);

    await control("PUT", "/__control/clock", {
      now: new Date(retriedRow[0].next_retry_at).toISOString(),
    });
    await control("PUT", "/__control/telegram", { mode: "success" });
    const recovered = await runOutbox([
      "worker",
      "--work-id",
      String(exhaustedWorkId),
    ]);
    expect(recovered.code, recovered.stderr).toBe(0);
    const recoveredRow = (
      await client.query(
        `SELECT status, attempt_count, outcome
         FROM outbox_outboxwork WHERE id = $1`,
        [exhaustedWorkId],
      )
    ).rows[0];
    expect(recoveredRow.status).toBe("completed");
    expect(recoveredRow.attempt_count).toBe(4);
    expect(recoveredRow.outcome.state).toBe("succeeded");
    const recoveredAttempts = await client.query(
      `SELECT outcome, failure_reason
       FROM outbox_notificationattempt
       WHERE work_id = $1 ORDER BY id`,
      [exhaustedWorkId],
    );
    expect(recoveredAttempts.rows.map((row) => row.outcome)).toEqual([
      "failed",
      "failed",
      "failed",
      "succeeded",
    ]);
    expect(recoveredAttempts.rows[0].failure_reason).toBe(
      "telegram_server_error",
    );
    const policyAfterRecovery = (
      await client.query(
        `SELECT message, scheduled_at, readiness_enabled, readiness_recipient,
                version
         FROM outbox_notificationpolicy WHERE id = 1`,
      )
    ).rows[0];
    expect(policyAfterRecovery).toEqual(policyBefore);
    expect(
      (
        await client.query(
          "SELECT customer_id::int AS id FROM outbox_notificationpolicy_recipients WHERE notificationpolicy_id = 1 ORDER BY customer_id",
        )
      ).rows,
    ).toEqual(policyRecipientsBefore.rows);
  } finally {
    await control("PUT", "/__control/clock", { now: null }).catch(() => {});
    await control("PUT", "/__control/telegram", { mode: "success" }).catch(
      () => {},
    );
    if (workIds.length > 0) {
      await client
        .query(
          "DELETE FROM outbox_notificationattempt WHERE work_id = ANY($1::bigint[])",
          [workIds],
        )
        .catch(() => {});
      await client
        .query("DELETE FROM outbox_outboxwork WHERE id = ANY($1::bigint[])", [
          workIds,
        ])
        .catch(() => {});
    }
    await client
      .query(
        "DELETE FROM audit_manageraction WHERE correlation_key = $1",
        ["manual-retry-exhausted-110804"],
      )
      .catch(() => {});
    await client.end();
  }
}, 60_000);
