import pg from "pg";
import { expect, test } from "vitest";
import {
  createManagerSession,
  fetchAdminPage,
  postAdminForm,
} from "../harness/admin";
import { runOutbox } from "../harness/outbox";
import { readHarnessState } from "../harness/state";

test("Editing a pending policy supersedes old scheduled work and delivers only to the current recipient", async () => {
  const state = readHarnessState();
  const sessionid = await createManagerSession("manager-110902");
  const firstId = "110902";
  const secondId = "110903";
  const client = new pg.Client({ ...state.database });
  await client.connect();
  let policyOriginal:
    | {
        message: string;
        scheduled_at: Date | null;
        readiness_enabled: boolean;
        readiness_recipient: string;
        version: number;
      }
    | undefined;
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
    await control("PUT", "/__control", {
      memberships: {
        [firstId]: { status: "member" },
        [secondId]: { status: "member" },
      },
    });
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
    await createCustomer(firstId);
    await createCustomer(secondId);
    const customers = await client.query(
      "SELECT id::int AS id, telegram_id::text AS telegram_id FROM access_customer WHERE telegram_id = ANY($1::bigint[])",
      [[firstId, secondId]],
    );
    const first = customers.rows.find((row) => row.telegram_id === firstId);
    const second = customers.rows.find((row) => row.telegram_id === secondId);
    expect(first).toBeDefined();
    expect(second).toBeDefined();

    const policyPath = "/admin/outbox/notificationpolicy/1/change/";
    const page = await fetchAdminPage(state, policyPath, sessionid);
    expect(page.status, page.html.slice(0, 500)).toBe(200);
    policyOriginal = (
      await client.query(
        `SELECT message, scheduled_at, readiness_enabled, readiness_recipient,
                version
         FROM outbox_notificationpolicy WHERE id = 1`,
      )
    ).rows[0] as typeof policyOriginal;
    const firstMessage = "پیام قدیمی ۱۱۰۹۰۲";
    const firstSave = await postAdminForm(state, policyPath, sessionid, page, {
      message: firstMessage,
      recipients: [String(first.id)],
      scheduled_at: "1404/01/10 09:00",
      optional_notifications_enabled: "on",
      readiness_enabled: "on",
      readiness_recipient: "customer",
      version: String(policyOriginal!.version),
      correlation_key: "policy-bug02-first-110902",
      reason: "First scheduled message",
    });
    expect(firstSave.status, firstSave.html.slice(0, 500)).toBe(302);
    const oldWork = (
      await client.query(
        `SELECT id::int AS id, status
         FROM outbox_outboxwork
         WHERE work_type = 'notification'
           AND effect_key = $1`,
        [`notification:policy:2:${first.id}`],
      )
    ).rows[0];
    expect(oldWork.status).toBe("pending");

    const secondMessage = "پیام اصلاح‌شده ۱۱۰۹۰۳";
    const freshPage = await fetchAdminPage(state, policyPath, sessionid);
    const secondSave = await postAdminForm(
      state,
      policyPath,
      sessionid,
      freshPage,
      {
        message: secondMessage,
        recipients: [String(second.id)],
        scheduled_at: "1404/01/11 10:00",
        optional_notifications_enabled: "on",
        readiness_enabled: "on",
        readiness_recipient: "customer",
        version: "2",
        correlation_key: "policy-bug02-second-110903",
        reason: "Corrected message and recipient",
      },
    );
    expect(secondSave.status, secondSave.html.slice(0, 500)).toBe(302);
    const oldAfter = (
      await client.query(
        `SELECT status, outcome, completed_at
         FROM outbox_outboxwork WHERE id = $1`,
        [oldWork.id],
      )
    ).rows[0];
    expect(oldAfter.status).toBe("skipped");
    expect(oldAfter.completed_at).not.toBeNull();
    expect(oldAfter.outcome).toEqual({
      state: "skipped",
      reason: "notification_policy_superseded",
    });
    const newWork = (
      await client.query(
        `SELECT id::int AS id, payload, next_retry_at
         FROM outbox_outboxwork
         WHERE work_type = 'notification'
           AND effect_key = $1`,
        [`notification:policy:3:${second.id}`],
      )
    ).rows[0];
    expect(newWork.payload.text).toBe(secondMessage);
    expect(new Date(newWork.next_retry_at).toISOString()).toBe(
      "2025-03-31T06:30:00.000Z",
    );
    expect(
      (
        await client.query(
          "SELECT count(*)::int AS count FROM outbox_outboxwork WHERE effect_key = $1",
          [`notification:policy:3:${first.id}`],
        )
      ).rows[0].count,
    ).toBe(0);

    await control("PUT", "/__control/clock", {
      now: "2025-03-30T05:30:00Z",
    });
    await control("PUT", "/__control/telegram", {
      mode: "success",
      clearMessages: true,
    });
    const oldRun = await runOutbox([
      "worker",
      "--work-id",
      String(oldWork.id),
    ]);
    expect(oldRun.code, oldRun.stderr).toBe(0);
    expect((await control("GET", "/__control")).messages).toEqual([]);

    await control("PUT", "/__control/clock", {
      now: "2025-03-31T06:30:00Z",
    });
    const newRun = await runOutbox([
      "worker",
      "--work-id",
      String(newWork.id),
    ]);
    expect(newRun.code, newRun.stderr).toBe(0);
    expect((await control("GET", "/__control")).messages).toEqual([
      { chatId: secondId, text: secondMessage },
    ]);
  } finally {
    await control("PUT", "/__control/clock", { now: null }).catch(() => {});
    await client
      .query(
        "DELETE FROM outbox_outboxwork WHERE effect_key LIKE 'notification:policy:%'",
      )
      .catch(() => {});
    await client
      .query(
        "DELETE FROM audit_manageraction WHERE correlation_key = ANY($1)",
        [
          [
            "policy-bug02-first-110902",
            "policy-bug02-second-110903",
          ],
        ],
      )
      .catch(() => {});
    await client
      .query(
        "DELETE FROM outbox_notificationpolicy_recipients WHERE notificationpolicy_id = 1",
      )
      .catch(() => {});
    if (policyOriginal) {
      await client
        .query(
          `UPDATE outbox_notificationpolicy
           SET message = $1, scheduled_at = $2, readiness_enabled = $3,
               readiness_recipient = $4, version = $5
           WHERE id = 1`,
          [
            policyOriginal.message,
            policyOriginal.scheduled_at,
            policyOriginal.readiness_enabled,
            policyOriginal.readiness_recipient,
            policyOriginal.version,
          ],
        )
        .catch(() => {});
    }
    await client
      .query(
        "UPDATE access_configuration SET optional_notifications_enabled = TRUE WHERE id = 1",
      )
      .catch(() => {});
    await client.end();
  }
}, 60_000);
