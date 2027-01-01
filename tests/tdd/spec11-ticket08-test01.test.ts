import pg from "pg";
import { expect, test } from "vitest";
import {
  createManagerSession,
  fetchAdminPage,
  postAdminForm,
} from "../harness/admin";
import { runOutbox } from "../harness/outbox";
import { readHarnessState } from "../harness/state";

test("Retry request for an already completed notice is rejected", async () => {
  const state = readHarnessState();
  const sessionid = await createManagerSession("manager-110801");
  const customerId = "110801";
  const effectKey = "notification:policy:1:110801";
  const client = new pg.Client({ ...state.database });
  await client.connect();
  let workId: number | undefined;
  try {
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
    const customer = await client.query(
      "SELECT id::int AS id FROM access_customer WHERE telegram_id = $1",
      [customerId],
    );
    const completedAt = "2027-01-01T10:00:00.000Z";
    const inserted = await client.query(
      `INSERT INTO outbox_outboxwork
         (work_type, status, effect_key, target_version, payload,
          attempt_count, verification_attempt_count, next_retry_at,
          failure_reason, outcome, completed_at, created_at)
       VALUES ('notification', 'completed', $1, 1, $2::jsonb, 1, 0, $3,
               '', $4::jsonb, $3, NOW())
       RETURNING id::int AS id`,
      [
        effectKey,
        JSON.stringify({
          customer_id: customer.rows[0].id,
          telegram_id: Number(customerId),
          text: "PRIVATE-NOTICE-110801",
          optional: true,
        }),
        completedAt,
        JSON.stringify({
          state: "succeeded",
          action: "send_message",
          response: { ok: true, result: { message_id: 1 } },
        }),
      ],
    );
    workId = inserted.rows[0].id as number;
    const before = (
      await client.query(
        `SELECT status, attempt_count, completed_at, outcome
         FROM outbox_outboxwork WHERE id = $1`,
        [workId],
      )
    ).rows[0];
    const url = `/admin/outbox/outboxwork/${workId}/retry-notification/`;
    const page = await fetchAdminPage(state, url, sessionid);
    expect(page.status, page.html.slice(0, 500)).toBe(200);
    expect(page.html).not.toContain("PRIVATE-NOTICE-110801");
    const rejected = await postAdminForm(state, url, sessionid, page, {
      correlation_key: "retry-completed-110801",
      reason: "Attempt to retry a completed notice",
    });
    expect(rejected.status, rejected.html.slice(0, 500)).toBe(409);
    const after = (
      await client.query(
        `SELECT status, attempt_count, completed_at, outcome
         FROM outbox_outboxwork WHERE id = $1`,
        [workId],
      )
    ).rows[0];
    expect(after).toEqual(before);
    expect(
      (
        await client.query(
          "SELECT count(*)::int AS count FROM audit_manageraction WHERE correlation_key = $1",
          ["retry-completed-110801"],
        )
      ).rows[0].count,
    ).toBe(0);
    await fetch(`${state.telegramApiBaseUrl}/__control/telegram`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ clearMessages: true }),
    });
    const replay = await runOutbox(["worker", "--work-id", String(workId)]);
    expect(replay.code, replay.stderr).toBe(0);
    const telegram = await (
      await fetch(`${state.telegramApiBaseUrl}/__control`)
    ).json();
    expect(telegram.messages).toEqual([]);
  } finally {
    if (workId !== undefined) {
      await client
        .query("DELETE FROM outbox_outboxwork WHERE id = $1", [workId])
        .catch(() => {});
    }
    await client.end();
  }
}, 30_000);
