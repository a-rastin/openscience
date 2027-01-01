import pg from "pg";
import { expect, test } from "vitest";
import {
  createManagerSession,
  fetchAdminPage,
  postAdminForm,
} from "../harness/admin";
import { runOutbox } from "../harness/outbox";
import { readHarnessState } from "../harness/state";

test("Editing notification policy preserves prior send outcomes and rolled-back readiness replays without duplicate work", async () => {
  const state = readHarnessState();
  const sessionid = await createManagerSession("manager-110706");
  const firstId = "110706";
  const secondId = "110707";
  const reference = "rollback-ready-110706";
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
  let orderId: number | undefined;
  const control = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${state.telegramApiBaseUrl}${path}`, {
      method,
      headers: { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    expect(response.status).toBe(200);
    return response.json();
  };
  const triggerName = "fail_policy_ready_notice_110706";
  const functionName = "fail_policy_ready_notice_fn_110706";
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
    const firstMessage = "پیام نخست ۱۱۰۷۰۶";
    const firstSave = await postAdminForm(state, policyPath, sessionid, page, {
      message: firstMessage,
      recipients: [String(first.id)],
      scheduled_at: "1404/01/10 09:00",
      optional_notifications_enabled: "on",
      readiness_enabled: "on",
      readiness_recipient: "customer",
      version: String(policyOriginal!.version),
      correlation_key: "policy-first-110706",
      reason: "First scheduled message",
    });
    expect(firstSave.status, firstSave.html.slice(0, 500)).toBe(302);
    const oldWork = (
      await client.query(
        `SELECT id::int AS id, payload, next_retry_at
         FROM outbox_outboxwork
         WHERE work_type = 'notification'
           AND effect_key = $1`,
        [`notification:policy:2:${first.id}`],
      )
    ).rows[0];
    expect(new Date(oldWork.next_retry_at).toISOString()).toBe(
      "2025-03-30T05:30:00.000Z",
    );
    await control("PUT", "/__control/clock", {
      now: "2025-03-30T05:30:00Z",
    });
    await control("PUT", "/__control/telegram", { mode: "success" });
    const delivered = await runOutbox([
      "worker",
      "--work-id",
      String(oldWork.id),
    ]);
    expect(delivered.code, delivered.stderr).toBe(0);
    const completedOld = (
      await client.query(
        `SELECT status, attempt_count, outcome, completed_at, payload
         FROM outbox_outboxwork WHERE id = $1`,
        [oldWork.id],
      )
    ).rows[0];
    expect(completedOld.status).toBe("completed");
    expect(completedOld.attempt_count).toBe(1);
    expect(completedOld.outcome.state).toBe("succeeded");
    expect(completedOld.completed_at).not.toBeNull();
    expect(completedOld.payload.text).toBe(firstMessage);

    const freshPage = await fetchAdminPage(state, policyPath, sessionid);
    const secondMessage = "پیام دوم ۱۱۰۷۰۶";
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
        correlation_key: "policy-second-110706",
        reason: "Edited scheduled message",
      },
    );
    expect(secondSave.status, secondSave.html.slice(0, 500)).toBe(302);
    expect(
      (
        await client.query(
          "SELECT message, version FROM outbox_notificationpolicy WHERE id = 1",
        )
      ).rows[0],
    ).toEqual({ message: secondMessage, version: 3 });
    const oldAfter = (
      await client.query(
        `SELECT status, attempt_count, outcome, completed_at, payload
         FROM outbox_outboxwork WHERE id = $1`,
        [oldWork.id],
      )
    ).rows[0];
    expect(oldAfter).toEqual(completedOld);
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
    await control("PUT", "/__control/telegram", { clearMessages: true });
    const repeat = await runOutbox(["worker", "--work-id", String(oldWork.id)]);
    expect(repeat.code, repeat.stderr).toBe(0);
    expect((await control("GET", "/__control")).messages).toEqual([]);
    const oldReplay = (
      await client.query(
        `SELECT status, attempt_count, outcome, completed_at, payload
         FROM outbox_outboxwork WHERE id = $1`,
        [oldWork.id],
      )
    ).rows[0];
    expect(oldReplay).toEqual(completedOld);

    const order = await client.query(
      `INSERT INTO orders_order
         (customer_id, reference, title, researcher_name, state, offering,
          intake_completed, version)
       VALUES ($1, $2, 'Rollback readiness 110706', 'Researcher', 'accepted',
               'paper', TRUE, 2)
       RETURNING id::int AS id`,
      [first.id, reference],
    );
    orderId = order.rows[0].id as number;
    await client.query(
      `INSERT INTO orders_filereference
         (order_id, reference, purpose, available, version)
       VALUES ($1, $2, 'archive', TRUE, 2)`,
      [orderId, "rollback-ready-archive-110706"],
    );
    const readyPath = `/admin/orders/order/${orderId}/ready/`;
    const readyPage = await fetchAdminPage(state, readyPath, sessionid);
    expect(readyPage.status, readyPage.html.slice(0, 500)).toBe(200);
    await client.query(
      `CREATE OR REPLACE FUNCTION ${functionName}()
       RETURNS trigger AS $$
       BEGIN
         IF NEW.payload->>'order_reference' = '${reference}' THEN
           RAISE EXCEPTION 'injected readiness notice failure';
         END IF;
         RETURN NEW;
       END;
       $$ LANGUAGE plpgsql`,
    );
    await client.query(
      `CREATE TRIGGER ${triggerName}
       BEFORE INSERT ON outbox_outboxwork
       FOR EACH ROW EXECUTE FUNCTION ${functionName}()`,
    );
    const failed = await postAdminForm(state, readyPath, sessionid, readyPage, {
      expected_version: "2",
      correlation_key: "rollback-ready-110706",
    });
    expect(failed.status).toBeGreaterThanOrEqual(500);
    const rolledBack = await client.query(
      `SELECT
         (SELECT state FROM orders_order WHERE id = $1) AS state,
         (SELECT version FROM orders_order WHERE id = $1) AS version,
         (SELECT count(*)::int FROM audit_manageraction
          WHERE correlation_key = $2) AS audits,
         (SELECT count(*)::int FROM outbox_outboxwork
          WHERE payload->>'order_reference' = $3) AS works`,
      [orderId, "rollback-ready-110706", reference],
    );
    expect(rolledBack.rows).toEqual([
      { state: "accepted", version: 2, audits: 0, works: 0 },
    ]);
    await client.query(
      `DROP TRIGGER ${triggerName} ON outbox_outboxwork`,
    );
    await client.query(`DROP FUNCTION ${functionName}()`);
    const retried = await postAdminForm(
      state,
      readyPath,
      sessionid,
      await fetchAdminPage(state, readyPath, sessionid),
      {
        expected_version: "2",
        correlation_key: "rollback-ready-110706",
      },
    );
    expect(retried.status, retried.html.slice(0, 500)).toBe(302);
    const replay = await postAdminForm(
      state,
      readyPath,
      sessionid,
      readyPage,
      {
        expected_version: "2",
        correlation_key: "rollback-ready-110706",
      },
    );
    expect(replay.status, replay.html.slice(0, 500)).toBe(302);
    const freshKey = await postAdminForm(
      state,
      readyPath,
      sessionid,
      readyPage,
      {
        expected_version: "2",
        correlation_key: "rollback-ready-second-110706",
      },
    );
    expect(freshKey.status).toBe(409);
    const readyState = await client.query(
      `SELECT
         (SELECT state FROM orders_order WHERE id = $1) AS state,
         (SELECT count(*)::int FROM audit_manageraction
          WHERE correlation_key = $2) AS audits,
         (SELECT count(*)::int FROM outbox_outboxwork
          WHERE work_type = 'notification'
            AND effect_key = $3) AS notices`,
      [
        orderId,
        "rollback-ready-110706",
        `notification:order_ready:${reference}`,
      ],
    );
    expect(readyState.rows).toEqual([
      { state: "ready_for_final_payment", audits: 1, notices: 1 },
    ]);
    expect(
      (
        await client.query(
          "SELECT optional_notifications_enabled FROM access_configuration WHERE id = 1",
        )
      ).rows[0].optional_notifications_enabled,
    ).toBe(true);
  } finally {
    await control("PUT", "/__control/clock", { now: null }).catch(() => {});
    await client
      .query(
        `DROP TRIGGER IF EXISTS ${triggerName} ON outbox_outboxwork`,
      )
      .catch(() => {});
    await client
      .query(`DROP FUNCTION IF EXISTS ${functionName}()`)
      .catch(() => {});
    await client
      .query(
        "DELETE FROM outbox_outboxwork WHERE effect_key LIKE 'notification:policy:%' OR payload->>'order_reference' = $1",
        [reference],
      )
      .catch(() => {});
    await client
      .query(
        "DELETE FROM audit_manageraction WHERE correlation_key = ANY($1)",
        [
          [
            "policy-first-110706",
            "policy-second-110706",
            "rollback-ready-110706",
          ],
        ],
      )
      .catch(() => {});
    await client
      .query(
        "DELETE FROM outbox_notificationpolicy_recipients WHERE notificationpolicy_id = 1",
      )
      .catch(() => {});
    if (orderId !== undefined) {
      await client
        .query("DELETE FROM orders_order WHERE id = $1", [orderId])
        .catch(() => {});
    }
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
}, 90_000);
