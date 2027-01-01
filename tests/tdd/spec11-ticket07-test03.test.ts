import pg from "pg";
import { expect, test } from "vitest";
import {
  createManagerSession,
  fetchAdminPage,
  postAdminForm,
} from "../harness/admin";
import { runOutbox } from "../harness/outbox";
import { readHarnessState } from "../harness/state";

test("Disabling optional notifications suppresses optional sends while an Order readiness notice remains queued for its owner", async () => {
  const state = readHarnessState();
  const sessionid = await createManagerSession("manager-110704");
  const senderId = "110704";
  const reference = "optional-ready-110704";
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
  try {
    await control("PUT", "/__control", {
      memberships: { [senderId]: { status: "member" } },
    });
    const started = await fetch(`${state.baseUrl}/private/v1/updates/`, {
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
    expect(started.status).toBe(200);
    const customer = (
      await client.query(
        "SELECT id::int AS id FROM access_customer WHERE telegram_id = $1",
        [senderId],
      )
    ).rows[0];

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
    const disabled = await postAdminForm(state, policyPath, sessionid, page, {
      message: "پیام اختیاری ۱۱۰۷۰۴",
      recipients: [String(customer.id)],
      scheduled_at: "1404/01/10 09:00",
      optional_notifications_enabled: "",
      readiness_enabled: "on",
      readiness_recipient: "customer",
      version: String(policyOriginal!.version),
      correlation_key: "disable-optional-110704",
      reason: "Disable optional notifications",
    });
    expect(disabled.status, disabled.html.slice(0, 500)).toBe(302);
    expect(
      (
        await client.query(
          "SELECT optional_notifications_enabled FROM access_configuration WHERE id = 1",
        )
      ).rows,
    ).toEqual([{ optional_notifications_enabled: false }]);
    expect(
      (
        await client.query(
          "SELECT count(*)::int AS count FROM outbox_outboxwork WHERE effect_key LIKE 'notification:policy:%'",
        )
      ).rows[0].count,
    ).toBe(0);

    const optionalWork = await client.query(
      `INSERT INTO outbox_outboxwork
         (work_type, status, effect_key, target_version, payload,
          attempt_count, verification_attempt_count, next_retry_at,
          failure_reason)
       VALUES ('notification', 'pending', $1, 1, $2, 0, 0, NOW(), '')
       RETURNING id::int AS id`,
      [
        "notification:optional-skip-110704",
        JSON.stringify({
          customer_id: customer.id,
          telegram_id: Number(senderId),
          text: "پیام اختیاری پیشین ۱۱۰۷۰۴",
          optional: true,
        }),
      ],
    );
    const optionalWorkId = optionalWork.rows[0].id as number;
    await control("PUT", "/__control/telegram", { mode: "success" });
    const skippedRun = await runOutbox([
      "worker",
      "--work-id",
      String(optionalWorkId),
    ]);
    expect(skippedRun.code, skippedRun.stderr).toBe(0);
    expect(
      (
        await client.query(
          "SELECT status, completed_at FROM outbox_outboxwork WHERE id = $1",
          [optionalWorkId],
        )
      ).rows[0],
    ).toMatchObject({ status: "skipped" });
    const messages = (await control("GET", "/__control")).messages as Array<{
      chatId: string;
      text: string;
    }>;
    expect(
      messages.filter((message) => message.chatId === String(senderId)),
    ).toEqual([]);

    const order = await client.query(
      `INSERT INTO orders_order
         (customer_id, reference, title, researcher_name, state, offering,
          intake_completed, version)
       VALUES ($1, $2, 'Optional ready order 110704', 'Researcher', 'accepted',
               'paper', TRUE, 1)
       RETURNING id::int AS id`,
      [customer.id, reference],
    );
    orderId = order.rows[0].id as number;
    await client.query(
      `INSERT INTO orders_filereference
         (order_id, reference, purpose, available, version)
       VALUES ($1, $2, 'archive', TRUE, 1)`,
      [orderId, "optional-ready-archive-110704"],
    );
    const readyPath = `/admin/orders/order/${orderId}/ready/`;
    const readyPage = await fetchAdminPage(state, readyPath, sessionid);
    expect(readyPage.status, readyPage.html.slice(0, 500)).toBe(200);
    const ready = await postAdminForm(state, readyPath, sessionid, readyPage, {
      expected_version: "1",
      correlation_key: "ready-disabled-optional-110704",
    });
    expect(ready.status, ready.html.slice(0, 500)).toBe(302);
    const notices = await client.query(
      `SELECT effect_key, status, payload
       FROM outbox_outboxwork
       WHERE work_type = 'notification'
         AND effect_key = $1`,
      [`notification:order_ready:${reference}`],
    );
    expect(notices.rows).toHaveLength(1);
    expect(notices.rows[0].status).toBe("pending");
    expect(notices.rows[0].payload).toMatchObject({
      order_reference: reference,
      customer_id: customer.id,
      telegram_id: Number(senderId),
    });
    expect(notices.rows[0].payload.optional).toBeUndefined();
    expect(String(notices.rows[0].payload.text)).toContain("آماده");
    expect(
      (
        await client.query(
          "SELECT optional_notifications_enabled FROM access_configuration WHERE id = 1",
        )
      ).rows[0].optional_notifications_enabled,
    ).toBe(false);
  } finally {
    await client
      .query(
        "DELETE FROM outbox_outboxwork WHERE effect_key LIKE 'notification:%110704%'",
      )
      .catch(() => {});
    await client
      .query("DELETE FROM audit_manageraction WHERE correlation_key = ANY($1)", [
        ["disable-optional-110704", "ready-disabled-optional-110704"],
      ])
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
}, 60_000);
