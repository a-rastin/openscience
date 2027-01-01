import pg from "pg";
import { expect, test } from "vitest";
import {
  createManagerSession,
  fetchAdminPage,
  postAdminForm,
} from "../harness/admin";
import { runOutbox } from "../harness/outbox";
import { readHarnessState } from "../harness/state";

test("Manual retry after a recorded successful outcome is rejected and normal completion recovers once", async () => {
  const state = readHarnessState();
  const sessionid = await createManagerSession("manager-111001");
  const customerId = "111001";
  const effectKey = "notification:retry:111001";
  const secretText = "PRIVATE-OUTCOME-111001";
  const now = "2027-01-01T10:00:00Z";
  const client = new pg.Client({ ...state.database });
  await client.connect();
  let workId: number | undefined;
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
    await control("PUT", "/__control/clock", { now });
    await control("PUT", "/__control/telegram", { mode: "server_error" });
    const failedWorker = await runOutbox([
      "worker",
      "--work-id",
      String(workId),
    ]);
    expect(failedWorker.code, failedWorker.stderr).toBe(0);
    const failed = (
      await client.query(
        `SELECT status, attempt_count, next_retry_at
         FROM outbox_outboxwork WHERE id = $1`,
        [workId],
      )
    ).rows[0];
    expect(failed.status).toBe("pending");
    expect(failed.attempt_count).toBe(1);
    const retryTime = new Date(failed.next_retry_at).toISOString();

    await control("PUT", "/__control/clock", { now: retryTime });
    await control("PUT", "/__control/telegram", { mode: "success" });
    const interrupted = await runOutbox([
      "worker",
      "--work-id",
      String(workId),
      "--interrupt-after-outcome",
    ]);
    expect(interrupted.code).not.toBe(0);
    expect((await control("GET", "/__control")).messages).toEqual([
      { chatId: customerId, text: secretText },
    ]);
    const interruptedWork = (
      await client.query(
        `SELECT status, outcome, attempt_count, completed_at, lease_expires_at
         FROM outbox_outboxwork WHERE id = $1`,
        [workId],
      )
    ).rows[0];
    expect(interruptedWork.status).toBe("pending");
    expect(interruptedWork.completed_at).toBeNull();
    expect(interruptedWork.outcome.state).toBe("succeeded");
    const recordedOutcome = interruptedWork.outcome;
    const attemptsBefore = (
      await client.query(
        `SELECT id, outcome, attempted_at
         FROM outbox_notificationattempt
         WHERE work_id = $1 ORDER BY id`,
        [workId],
      )
    ).rows;
    expect(attemptsBefore.map((row) => row.outcome)).toEqual([
      "failed",
      "succeeded",
    ]);

    const expiredTime = new Date(
      new Date(interruptedWork.lease_expires_at).getTime() + 1000,
    ).toISOString();
    await control("PUT", "/__control/clock", { now: expiredTime });
    const retryPath = `/admin/outbox/outboxwork/${workId}/retry-notification/`;
    const retryPage = await fetchAdminPage(state, retryPath, sessionid);
    expect(retryPage.status, retryPage.html.slice(0, 500)).toBe(200);
    const rejected = await postAdminForm(
      state,
      retryPath,
      sessionid,
      retryPage,
      {
        correlation_key: "manual-retry-succeeded-outcome-111001",
        reason: "Attempt manual retry after a recorded success",
      },
    );
    expect(rejected.status, rejected.html.slice(0, 500)).toBe(409);
    const preserved = (
      await client.query(
        `SELECT status, outcome, attempt_count, completed_at
         FROM outbox_outboxwork WHERE id = $1`,
        [workId],
      )
    ).rows[0];
    expect(preserved.status).toBe("pending");
    expect(preserved.outcome).toEqual(recordedOutcome);
    expect(preserved.attempt_count).toBe(1);
    expect(preserved.completed_at).toBeNull();
    expect(
      (
        await client.query(
          "SELECT count(*)::int AS count FROM audit_manageraction WHERE correlation_key = $1",
          ["manual-retry-succeeded-outcome-111001"],
        )
      ).rows[0].count,
    ).toBe(0);
    expect(
      (
        await client.query(
          `SELECT id, outcome, attempted_at
           FROM outbox_notificationattempt
           WHERE work_id = $1 ORDER BY id`,
          [workId],
        )
      ).rows,
    ).toEqual(attemptsBefore);

    const recovered = await runOutbox([
      "worker",
      "--work-id",
      String(workId),
    ]);
    expect(recovered.code, recovered.stderr).toBe(0);
    expect((await control("GET", "/__control")).messages).toEqual([
      { chatId: customerId, text: secretText },
    ]);
    const completed = (
      await client.query(
        `SELECT status, outcome, attempt_count, completed_at
         FROM outbox_outboxwork WHERE id = $1`,
        [workId],
      )
    ).rows[0];
    expect(completed.status).toBe("completed");
    expect(completed.outcome).toEqual(recordedOutcome);
    expect(completed.attempt_count).toBe(2);
    expect(new Date(completed.completed_at).toISOString()).toBe(expiredTime);
    const attemptsAfter = (
      await client.query(
        `SELECT id, outcome, attempted_at
         FROM outbox_notificationattempt
         WHERE work_id = $1 ORDER BY id`,
        [workId],
      )
    ).rows;
    expect(attemptsAfter).toEqual(attemptsBefore);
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
    await client
      .query(
        "DELETE FROM audit_manageraction WHERE correlation_key = $1",
        ["manual-retry-succeeded-outcome-111001"],
      )
      .catch(() => {});
    await client.end();
  }
}, 60_000);
