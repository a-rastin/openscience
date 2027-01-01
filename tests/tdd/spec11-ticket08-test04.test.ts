import pg from "pg";
import { expect, test } from "vitest";
import {
  createManagerSession,
  fetchAdminPage,
  postAdminForm,
} from "../harness/admin";
import { runOutbox } from "../harness/outbox";
import { readHarnessState } from "../harness/state";

test("Concurrent retry requests and worker restart produce a single successful send", async () => {
  const state = readHarnessState();
  const sessionid = await createManagerSession("manager-110806");
  const customerId = "110806";
  const effectKey = "notification:concurrent:110806";
  const secretText = "PRIVATE-CONCURRENT-110806";
  const now = "2027-01-01T10:00:00Z";
  const next = "2027-01-01T10:00:05Z";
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
        `SELECT status, attempt_count, failure_reason, next_retry_at
         FROM outbox_outboxwork WHERE id = $1`,
        [workId],
      )
    ).rows[0];
    expect(failed.status).toBe("pending");
    expect(failed.attempt_count).toBe(1);
    expect(failed.failure_reason).toBe("telegram_server_error");
    expect(new Date(failed.next_retry_at).toISOString()).toBe(next);

    await client.query(
      `UPDATE outbox_outboxwork
       SET lease_expires_at = $2, claim_token = 'active-worker-110806'
       WHERE id = $1`,
      [workId, "2027-01-01T10:01:05Z"],
    );
    const retryPath = `/admin/outbox/outboxwork/${workId}/retry-notification/`;
    const retryPage = await fetchAdminPage(state, retryPath, sessionid);
    expect(retryPage.status, retryPage.html.slice(0, 500)).toBe(200);
    const active = await postAdminForm(state, retryPath, sessionid, retryPage, {
      correlation_key: "retry-active-110806",
      reason: "Retry while another worker holds the lease",
    });
    expect(active.status, active.html.slice(0, 500)).toBe(409);
    const activeWork = (
      await client.query(
        `SELECT claim_token, lease_expires_at, attempt_count
         FROM outbox_outboxwork WHERE id = $1`,
        [workId],
      )
    ).rows[0];
    expect(activeWork.claim_token).toBe("active-worker-110806");
    expect(new Date(activeWork.lease_expires_at).toISOString()).toBe(
      "2027-01-01T10:01:05.000Z",
    );
    expect(
      (
        await client.query(
          "SELECT count(*)::int AS count FROM audit_manageraction WHERE correlation_key = $1",
          ["retry-active-110806"],
        )
      ).rows[0].count,
    ).toBe(0);
    await client.query(
      `UPDATE outbox_outboxwork
       SET lease_expires_at = NULL, claim_token = NULL
       WHERE id = $1`,
      [workId],
    );
    await control("PUT", "/__control/clock", { now: next });

    const responses = await Promise.all(
      [1, 2, 3].map(() =>
        postAdminForm(state, retryPath, sessionid, retryPage, {
          correlation_key: "retry-concurrent-110806",
          reason: "Recover failed notification once",
        }),
      ),
    );
    for (const retried of responses) {
      expect(retried.status, retried.html.slice(0, 500)).toBe(302);
    }
    const retriedWork = (
      await client.query(
        `SELECT status, attempt_count, failure_reason, effect_key,
                next_retry_at
         FROM outbox_outboxwork WHERE id = $1`,
        [workId],
      )
    ).rows[0];
    expect(retriedWork).toMatchObject({
      status: "pending",
      attempt_count: 1,
      failure_reason: "",
      effect_key: effectKey,
    });
    expect(
      (
        await client.query(
          "SELECT count(*)::int AS count FROM audit_manageraction WHERE correlation_key = $1",
          ["retry-concurrent-110806"],
        )
      ).rows[0].count,
    ).toBe(1);
    expect(
      (
        await client.query(
          "SELECT count(*)::int AS count FROM outbox_outboxwork WHERE effect_key = $1",
          [effectKey],
        )
      ).rows[0].count,
    ).toBe(1);
    const conflict = await postAdminForm(
      state,
      retryPath,
      sessionid,
      retryPage,
      {
        correlation_key: "retry-concurrent-110806",
        reason: "Changed reason for the same key",
      },
    );
    expect(conflict.status).toBe(409);

    const retryTime = new Date(retriedWork.next_retry_at).toISOString();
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
    expect(new Date(interruptedWork.lease_expires_at).getTime()).toBeGreaterThan(
      new Date(now).getTime(),
    );
    const firstOutcome = interruptedWork.outcome;
    const attemptsBefore = await client.query(
      `SELECT outcome, attempted_at
       FROM outbox_notificationattempt
       WHERE work_id = $1 ORDER BY id`,
      [workId],
    );
    expect(attemptsBefore.rows.map((row) => row.outcome)).toEqual([
      "failed",
      "succeeded",
    ]);
    const successAttemptedAt = new Date(
      attemptsBefore.rows[1].attempted_at,
    ).toISOString();

    const restartNow = new Date(
      new Date(interruptedWork.lease_expires_at).getTime() + 1000,
    ).toISOString();
    await control("PUT", "/__control/clock", { now: restartNow });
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
    expect(completed.attempt_count).toBe(2);
    expect(completed.outcome).toEqual(firstOutcome);
    expect(new Date(completed.completed_at).toISOString()).toBe(restartNow);
    const attemptsAfter = await client.query(
      `SELECT outcome, attempted_at
       FROM outbox_notificationattempt
       WHERE work_id = $1 ORDER BY id`,
      [workId],
    );
    expect(attemptsAfter.rows.map((row) => row.outcome)).toEqual([
      "failed",
      "succeeded",
    ]);
    expect(
      new Date(attemptsAfter.rows[1].attempted_at).toISOString(),
    ).toBe(successAttemptedAt);

    await control("PUT", "/__control/clock", {
      now: new Date(new Date(restartNow).getTime() + 30_000).toISOString(),
    });
    const replay = await runOutbox(["worker", "--work-id", String(workId)]);
    expect(replay.code, replay.stderr).toBe(0);
    expect((await control("GET", "/__control")).messages).toEqual([
      { chatId: customerId, text: secretText },
    ]);
    const replayRow = (
      await client.query(
        `SELECT status, outcome, attempt_count, completed_at
         FROM outbox_outboxwork WHERE id = $1`,
        [workId],
      )
    ).rows[0];
    expect(replayRow).toEqual(completed);
    const replayRetry = await postAdminForm(
      state,
      retryPath,
      sessionid,
      retryPage,
      {
        correlation_key: "retry-concurrent-110806",
        reason: "Recover failed notification once",
      },
    );
    expect(replayRetry.status, replayRetry.html.slice(0, 500)).toBe(302);
    expect(
      (
        await client.query(
          "SELECT count(*)::int AS count FROM audit_manageraction WHERE correlation_key = $1",
          ["retry-concurrent-110806"],
        )
      ).rows[0].count,
    ).toBe(1);
    const afterReplayRetry = (
      await client.query(
        `SELECT status, outcome, attempt_count, completed_at
         FROM outbox_outboxwork WHERE id = $1`,
        [workId],
      )
    ).rows[0];
    expect(afterReplayRetry).toEqual(completed);
    expect(retryTime).toBe("2027-01-01T10:00:05.000Z");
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
        "DELETE FROM audit_manageraction WHERE correlation_key = ANY($1)",
        [
          [
            "retry-active-110806",
            "retry-concurrent-110806",
            "retry-second-key-110806",
          ],
        ],
      )
      .catch(() => {});
    await client.end();
  }
}, 60_000);
