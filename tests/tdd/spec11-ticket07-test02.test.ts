import pg from "pg";
import { expect, test } from "vitest";
import {
  createManagerSession,
  fetchAdminPage,
  postAdminForm,
} from "../harness/admin";
import { runOutbox } from "../harness/outbox";
import { readHarnessState } from "../harness/state";

test("Saving a Persian notification policy displays RTL text and Tehran schedule and schedules only intended recipients", async () => {
  const state = readHarnessState();
  const sessionid = await createManagerSession("manager-110702");
  const recipientId = "110702";
  const otherId = "110703";
  const message = "پیام فارسی آزمایشی ۱۱۰۷۰۲ برای مشتریان انتخاب‌شده.";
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
    await control("PUT", "/__control", {
      memberships: {
        [recipientId]: { status: "member" },
        [otherId]: { status: "member" },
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
    await createCustomer(recipientId);
    await createCustomer(otherId);
    const customers = await client.query(
      `SELECT id::int AS id, telegram_id::text AS telegram_id
       FROM access_customer WHERE telegram_id = ANY($1::bigint[])`,
      [[recipientId, otherId]],
    );
    const recipient = customers.rows.find(
      (row) => row.telegram_id === recipientId,
    );
    const other = customers.rows.find((row) => row.telegram_id === otherId);
    expect(recipient).toBeDefined();
    expect(other).toBeDefined();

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
    const saved = await postAdminForm(state, policyPath, sessionid, page, {
      message,
      recipients: [String(recipient.id)],
      scheduled_at: "1404/01/10 09:00",
      optional_notifications_enabled: "on",
      readiness_enabled: "on",
      readiness_recipient: "customer",
      version: String(policyOriginal!.version),
      correlation_key: "schedule-policy-110702",
      reason: "Scheduled announcement",
    });
    expect(saved.status, saved.html.slice(0, 500)).toBe(302);
    const stored = (
      await client.query(
        `SELECT message, scheduled_at, version
         FROM outbox_notificationpolicy WHERE id = 1`,
      )
    ).rows[0];
    expect(stored.message).toBe(message);
    expect(new Date(stored.scheduled_at).toISOString()).toBe(
      "2025-03-30T05:30:00.000Z",
    );
    expect(stored.version).toBe(policyOriginal!.version + 1);
    const storedRecipients = await client.query(
      `SELECT c.id::int AS id
       FROM outbox_notificationpolicy_recipients r
       JOIN access_customer c ON c.id = r.customer_id
       WHERE r.notificationpolicy_id = 1`,
    );
    expect(storedRecipients.rows).toEqual([{ id: recipient.id }]);
    expect(
      (
        await client.query(
          "SELECT optional_notifications_enabled FROM access_configuration WHERE id = 1",
        )
      ).rows,
    ).toEqual([{ optional_notifications_enabled: true }]);

    const reloaded = await fetchAdminPage(state, policyPath, sessionid);
    expect(reloaded.status, reloaded.html.slice(0, 500)).toBe(200);
    expect(reloaded.html).toContain('dir="rtl"');
    expect(reloaded.html).toContain(message);
    expect(reloaded.html).toContain("۱۴۰۴/۰۱/۱۰ ۰۹:۰۰");

    const works = await client.query(
      `SELECT id::int AS id, next_retry_at, payload
       FROM outbox_outboxwork
       WHERE work_type = 'notification'
         AND effect_key LIKE 'notification:policy:%'`,
    );
    expect(works.rows).toHaveLength(1);
    const work = works.rows[0];
    workIds.push(work.id);
    expect(new Date(work.next_retry_at).toISOString()).toBe(
      "2025-03-30T05:30:00.000Z",
    );
    expect(work.payload).toMatchObject({
      telegram_id: Number(recipientId),
      customer_id: recipient.id,
      text: message,
      optional: true,
    });
    const otherWorks = await client.query(
      "SELECT count(*)::int AS count FROM outbox_outboxwork WHERE payload->>'telegram_id' = $1",
      [otherId],
    );
    expect(otherWorks.rows[0].count).toBe(0);

    const queueUrl = `${state.telegramApiBaseUrl}/__valkey/enqueue`;
    const clearQueue = () =>
      control("PUT", "/__control/queue", { clear: true });
    await control("PUT", "/__control/clock", {
      now: "2025-03-30T05:29:59Z",
    });
    await clearQueue();
    const before = await runOutbox([
      "dispatch",
      "--queue-url",
      queueUrl,
      "--lease-seconds",
      "60",
    ]);
    expect(before.code, before.stderr).toBe(0);
    expect((await control("GET", "/__control")).queue).not.toContainEqual({
      work_id: work.id,
    });
    await control("PUT", "/__control/clock", {
      now: "2025-03-30T05:30:00Z",
    });
    await clearQueue();
    const due = await runOutbox([
      "dispatch",
      "--queue-url",
      queueUrl,
      "--lease-seconds",
      "60",
    ]);
    expect(due.code, due.stderr).toBe(0);
    expect((await control("GET", "/__control")).queue).toContainEqual({
      work_id: work.id,
    });
  } finally {
    await control("PUT", "/__control/clock", { now: null }).catch(() => {});
    await client
      .query(
        "DELETE FROM outbox_outboxwork WHERE effect_key LIKE 'notification:policy:%'",
      )
      .catch(() => {});
    await client
      .query(
        "DELETE FROM audit_manageraction WHERE correlation_key = $1",
        ["schedule-policy-110702"],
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
