import pg from "pg";
import { expect, test } from "vitest";
import {
  createManagerSession,
  fetchAdminPage,
  postAdminForm,
} from "../harness/admin";
import { readHarnessState } from "../harness/state";

test("Notification policy rejects invalid schedules and empty messages and stale edits while accepted changes commit redacted audit with idempotent retries", async () => {
  const state = readHarnessState();
  const sessionid = await createManagerSession("manager-110705");
  const client = new pg.Client({ ...state.database });
  await client.connect();
  let original:
    | {
        message: string;
        scheduled_at: Date | null;
        readiness_enabled: boolean;
        readiness_recipient: string;
        version: number;
      }
    | undefined;
  let recipientId: number | undefined;
  try {
    const customer = await client.query(
      `INSERT INTO access_customer (telegram_id, display_name, created_at)
       VALUES (110705, 'Audit Recipient 110705', NOW())
       RETURNING id::int AS id`,
    );
    recipientId = customer.rows[0].id as number;
    const policyPath = "/admin/outbox/notificationpolicy/1/change/";
    const page = await fetchAdminPage(state, policyPath, sessionid);
    expect(page.status, page.html.slice(0, 500)).toBe(200);
    original = (
      await client.query(
        `SELECT message, scheduled_at, readiness_enabled, readiness_recipient,
                version
         FROM outbox_notificationpolicy WHERE id = 1`,
      )
    ).rows[0] as typeof original;
    const basePayload = {
      message: "پیام معتبر ۱۱۰۷۰۵",
      recipients: [String(recipientId)],
      scheduled_at: "1404/01/10 09:00",
      optional_notifications_enabled: "on",
      readiness_enabled: "on",
      readiness_recipient: "customer",
      version: String(original!.version),
      reason: "Policy validation",
    };
    const invalidPayloads = [
      {
        ...basePayload,
        message: "   ",
        correlation_key: "invalid-empty-message-110705",
      },
      {
        ...basePayload,
        scheduled_at: "not-a-schedule",
        correlation_key: "invalid-schedule-text-110705",
      },
      {
        ...basePayload,
        scheduled_at: "1404/13/01 09:00",
        correlation_key: "invalid-schedule-month-110705",
      },
      {
        ...basePayload,
        scheduled_at: "1404/01/32 09:00",
        correlation_key: "invalid-schedule-day-110705",
      },
    ];
    for (const payload of invalidPayloads) {
      const rejected = await postAdminForm(
        state,
        policyPath,
        sessionid,
        page,
        payload,
      );
      expect(rejected.status, rejected.html.slice(0, 500)).toBe(400);
      const unchanged = (
        await client.query(
          `SELECT message, scheduled_at, readiness_enabled,
                  readiness_recipient, version
           FROM outbox_notificationpolicy WHERE id = 1`,
        )
      ).rows[0];
      expect(unchanged).toEqual(original);
      expect(
        (
          await client.query(
            "SELECT count(*)::int AS count FROM audit_manageraction WHERE correlation_key = $1",
            [payload.correlation_key],
          )
        ).rows[0].count,
      ).toBe(0);
    }

    await client.query(
      `UPDATE outbox_notificationpolicy
       SET message = 'Concurrent message 110705', version = $1
       WHERE id = 1`,
      [original.version + 1],
    );
    const stale = await postAdminForm(state, policyPath, sessionid, page, {
      ...basePayload,
      message: "Stale message 110705",
      correlation_key: "stale-policy-110705",
    });
    expect(stale.status, stale.html.slice(0, 500)).toBe(409);
    expect(stale.html).toContain(`Latest version is ${original.version + 1}`);
    expect(stale.html).toContain("Concurrent message 110705");
    const staleStored = (
      await client.query(
        "SELECT message, version FROM outbox_notificationpolicy WHERE id = 1",
      )
    ).rows[0];
    expect(staleStored).toEqual({
      message: "Concurrent message 110705",
      version: original.version + 1,
    });
    expect(
      (
        await client.query(
          "SELECT count(*)::int AS count FROM audit_manageraction WHERE correlation_key = $1",
          ["stale-policy-110705"],
        )
      ).rows[0].count,
    ).toBe(0);
    await client.query(
      `UPDATE outbox_notificationpolicy
       SET message = $1, version = $2
       WHERE id = 1`,
      [original.message, original.version],
    );
    await client.query(
      "UPDATE access_configuration SET optional_notifications_enabled = TRUE WHERE id = 1",
    );

    await client.query(
      `CREATE OR REPLACE FUNCTION fail_spec11_t07_policy_audit() RETURNS trigger AS $$
       BEGIN
         IF NEW.operation = 'update_notification_policy' THEN
           RAISE EXCEPTION 'injected policy audit failure 110705';
         END IF;
         RETURN NEW;
       END;
       $$ LANGUAGE plpgsql`,
    );
    await client.query(
      "CREATE TRIGGER fail_spec11_t07_policy_audit_trigger BEFORE INSERT ON audit_manageraction FOR EACH ROW EXECUTE FUNCTION fail_spec11_t07_policy_audit()",
    );
    const failedPayload = {
      ...basePayload,
      message: "پیام محرمانه ۱۱۰۷۰۵",
      correlation_key: "audit-policy-110705",
      reason: "Policy audit update",
    };
    const failed = await postAdminForm(
      state,
      policyPath,
      sessionid,
      page,
      failedPayload,
    );
    expect(failed.status, failed.html.slice(0, 500)).toBe(503);
    expect(
      (
        await client.query(
          "SELECT message, version FROM outbox_notificationpolicy WHERE id = 1",
        )
      ).rows[0],
    ).toEqual({ message: original.message, version: original.version });
    expect(
      (
        await client.query(
          "SELECT count(*)::int AS count FROM outbox_outboxwork WHERE effect_key LIKE 'notification:policy:%'",
        )
      ).rows[0].count,
    ).toBe(0);
    expect(
      (
        await client.query(
          "SELECT count(*)::int AS count FROM audit_manageraction WHERE correlation_key = $1",
          ["audit-policy-110705"],
        )
      ).rows[0].count,
    ).toBe(0);
    await client.query(
      "DROP TRIGGER fail_spec11_t07_policy_audit_trigger ON audit_manageraction",
    );

    const committed = await postAdminForm(
      state,
      policyPath,
      sessionid,
      page,
      failedPayload,
    );
    expect(committed.status, committed.html.slice(0, 500)).toBe(302);
    expect(
      (
        await client.query(
          "SELECT message, scheduled_at, version FROM outbox_notificationpolicy WHERE id = 1",
        )
      ).rows[0],
    ).toEqual({
      message: failedPayload.message,
      scheduled_at: new Date("2025-03-30T05:30:00.000Z"),
      version: original.version + 1,
    });
    const action = (
      await client.query(
        `SELECT u.username, a.target_type, a.target_id, a.operation, a.reason,
                a.before, a.after
         FROM audit_manageraction a
         JOIN auth_user u ON u.id = a.manager_id
         WHERE a.correlation_key = $1`,
        ["audit-policy-110705"],
      )
    ).rows[0];
    expect(action).toMatchObject({
      username: "manager-110705",
      target_type: "notification_policy",
      target_id: "1",
      operation: "update_notification_policy",
      reason: "Policy audit update",
    });
    expect(action.before.version).toBe(original.version);
    expect(action.after.version).toBe(original.version + 1);
    expect(action.before.message).toBe("[REDACTED]");
    expect(action.after.message).toBe("[REDACTED]");
    expect(action.after.recipient_customer_ids).toEqual([recipientId]);
    expect(JSON.stringify(action.after)).not.toContain(
      failedPayload.message,
    );

    const repeated = await postAdminForm(
      state,
      policyPath,
      sessionid,
      page,
      failedPayload,
    );
    expect(repeated.status, repeated.html.slice(0, 500)).toBe(302);
    expect(
      (
        await client.query(
          "SELECT message, version FROM outbox_notificationpolicy WHERE id = 1",
        )
      ).rows[0],
    ).toEqual({
      message: failedPayload.message,
      version: original.version + 1,
    });
    expect(
      (
        await client.query(
          "SELECT count(*)::int AS count FROM audit_manageraction WHERE correlation_key = $1",
          ["audit-policy-110705"],
        )
      ).rows[0].count,
    ).toBe(1);
    expect(
      (
        await client.query(
          "SELECT count(*)::int AS count FROM outbox_outboxwork WHERE effect_key LIKE 'notification:policy:%'",
        )
      ).rows[0].count,
    ).toBe(1);
    const conflict = await postAdminForm(
      state,
      policyPath,
      sessionid,
      page,
      { ...failedPayload, message: "پیام متفاوت ۱۱۰۷۰۵" },
    );
    expect(conflict.status, conflict.html.slice(0, 500)).toBe(409);
    expect(
      (
        await client.query(
          "SELECT message, version FROM outbox_notificationpolicy WHERE id = 1",
        )
      ).rows[0],
    ).toEqual({
      message: failedPayload.message,
      version: original.version + 1,
    });
  } finally {
    await client
      .query(
        "DROP TRIGGER IF EXISTS fail_spec11_t07_policy_audit_trigger ON audit_manageraction",
      )
      .catch(() => {});
    await client
      .query("DROP FUNCTION IF EXISTS fail_spec11_t07_policy_audit()")
      .catch(() => {});
    await client
      .query(
        "DELETE FROM outbox_outboxwork WHERE effect_key LIKE 'notification:policy:%'",
      )
      .catch(() => {});
    await client
      .query(
        "DELETE FROM audit_manageraction WHERE correlation_key = $1",
        ["audit-policy-110705"],
      )
      .catch(() => {});
    await client
      .query(
        "DELETE FROM outbox_notificationpolicy_recipients WHERE notificationpolicy_id = 1",
      )
      .catch(() => {});
    if (original) {
      await client
        .query(
          `UPDATE outbox_notificationpolicy
           SET message = $1, scheduled_at = $2, readiness_enabled = $3,
               readiness_recipient = $4, version = $5
           WHERE id = 1`,
          [
            original.message,
            original.scheduled_at,
            original.readiness_enabled,
            original.readiness_recipient,
            original.version,
          ],
        )
        .catch(() => {});
    }
    await client
      .query(
        "UPDATE access_configuration SET optional_notifications_enabled = TRUE WHERE id = 1",
      )
      .catch(() => {});
    if (recipientId !== undefined) {
      await client
        .query("DELETE FROM access_customer WHERE id = $1", [recipientId])
        .catch(() => {});
    }
    await client.end();
  }
}, 90_000);
