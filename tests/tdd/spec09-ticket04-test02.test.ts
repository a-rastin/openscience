import pg from "pg";
import { expect, test } from "vitest";
import {
  createManagerSession,
  fetchAdminPage,
  postAdminForm,
  postAdminMultipart,
} from "../harness/admin";
import { runOutbox } from "../harness/outbox";
import { readHarnessState } from "../harness/state";
import { validArchive } from "./spec09-ticket03-fixtures";

test("A failed private mirror does not block original readiness, the owner sees the Persian ready status and fixed payment while exactly one required notice is queued even with optional notifications disabled", async () => {
  const state = readHarnessState();
  const senderId = "990402";
  const reference = "readiness-ready-990402";
  const persian = /[\u0600-\u06FF]/;
  const client = new pg.Client({ ...state.database, database: state.database.name });
  await client.connect();
  try {
    const control = async (method: string, path: string, body: unknown) => {
      const response = await fetch(`${state.telegramApiBaseUrl}${path}`, {
        method,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      expect(response.status).toBe(200);
      return response.json();
    };
    await control("PUT", "/__control", {
      memberships: { [senderId]: { status: "member" } },
    });
    const update = async (body: Record<string, unknown>) => {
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
          ...body,
        }),
      });
      return { status: response.status, body: await response.json() };
    };
    expect((await update({ kind: "message", text: "/start" })).status).toBe(200);
    const customer = await client.query(
      "SELECT id::int AS id FROM access_customer WHERE telegram_id = $1",
      [senderId],
    );
    const customerId = customer.rows[0].id as number;
    await client.query(
      "UPDATE access_configuration SET optional_notifications_enabled = FALSE WHERE id = 1",
    );

    const order = await client.query(
      `INSERT INTO orders_order
         (customer_id, reference, title, researcher_name, offering, state,
          intake_completed, version)
       VALUES ($1, $2, 'Ready order 990402', 'Researcher 990402',
               'paper', 'accepted', TRUE, 3)
       RETURNING id::int AS id`,
      [customerId, reference],
    );
    const orderId = order.rows[0].id as number;
    const quote = await client.query(
      `INSERT INTO quotes_quote (order_id, option, total, duration)
       VALUES ($1, 'rush', 801, 4)
       RETURNING id::int AS id`,
      [orderId],
    );
    await client.query(
      `INSERT INTO payments_paymentobligation (quote_id, kind, amount, status)
       VALUES ($1, 'deposit', 401, 'paid'), ($1, 'final_payment', 400, 'unpaid')`,
      [quote.rows[0].id],
    );

    const session = await createManagerSession("ready-manager-990402");
    const archivePath = `/admin/orders/order/${orderId}/archive/`;
    const archivePage = await fetchAdminPage(state, archivePath, session);
    const uploaded = await postAdminMultipart(
      state,
      archivePath,
      session,
      archivePage,
      { expected_version: "3", correlation_key: "ready-archive-990402" },
      { field: "archive", name: "delivery.zip", content: validArchive("paper") },
    );
    expect(uploaded.status, uploaded.html.slice(0, 500)).toBe(302);
    const archive = (
      await client.query(
        `SELECT id::int AS id, reference, version
         FROM orders_filereference
         WHERE order_id = $1 AND purpose = 'archive' AND revision_id IS NULL`,
        [orderId],
      )
    ).rows[0];
    expect(archive.version).toBe(4);
    const mirror = (
      await client.query(
        `SELECT w.id::int AS id
         FROM outbox_outboxwork w
         WHERE w.work_type = 'document_mirror'
           AND w.payload->>'document_reference' = $1`,
        [archive.reference],
      )
    ).rows[0];
    await control("PUT", "/__control/telegram", { mode: "server_error" });
    const failedMirror = await runOutbox(["worker", "--work-id", String(mirror.id)]);
    expect(failedMirror.code, failedMirror.stderr).toBe(0);
    const mirrorRow = await client.query(
      "SELECT status, attempt_count, failure_reason, completed_at FROM outbox_outboxwork WHERE id = $1",
      [mirror.id],
    );
    expect(mirrorRow.rows[0]).toMatchObject({
      status: "pending",
      attempt_count: 1,
      failure_reason: "telegram_server_error",
      completed_at: null,
    });
    await control("PUT", "/__control/telegram", { mode: "success" });

    const readyPath = `/admin/orders/order/${orderId}/ready/`;
    const readyPage = await fetchAdminPage(state, readyPath, session);
    expect(readyPage.status).toBe(200);
    const ready = await postAdminForm(state, readyPath, session, readyPage, {
      expected_version: "4",
      correlation_key: "mark-ready-990402",
    });
    expect(ready.status, ready.html.slice(0, 500)).toBe(302);

    const stored = await client.query(
      `SELECT state, version, revision_confirmed_at, revision_due_at
       FROM orders_order WHERE id = $1`,
      [orderId],
    );
    expect(stored.rows).toEqual([
      {
        state: "ready_for_final_payment",
        version: 4,
        revision_confirmed_at: null,
        revision_due_at: null,
      },
    ]);
    const notices = await client.query(
      `SELECT effect_key, status, target_version, payload
       FROM outbox_outboxwork
       WHERE work_type = 'notification'
         AND payload->>'order_reference' = $1`,
      [reference],
    );
    expect(notices.rows).toHaveLength(1);
    expect(notices.rows[0]).toMatchObject({
      effect_key: `notification:order_ready:${reference}`,
      status: "pending",
      target_version: 4,
      payload: {
        order_reference: reference,
        customer_id: customerId,
        telegram_id: Number(senderId),
      },
    });
    expect(String(notices.rows[0].payload.text)).toMatch(persian);
    expect(String(notices.rows[0].payload.text)).toContain(reference);
    const optionalFlag = await client.query(
      "SELECT optional_notifications_enabled FROM access_configuration WHERE id = 1",
    );
    expect(optionalFlag.rows).toEqual([
      { optional_notifications_enabled: false },
    ]);

    const detail = await update({ kind: "callback", text: `order:${reference}` });
    expect(detail.status).toBe(200);
    expect(String(detail.body.message)).toContain("آماده تسویه‌حساب");
    expect(detail.body.buttons).toContainEqual({
      text: "پرداخت تسویه‌حساب",
      action: `pay:final_payment:${reference}`,
    });
    const history = await update({
      kind: "callback",
      text: "view:order_history",
    });
    expect(history.status).toBe(200);
    expect(String(history.body.message)).toContain("آماده تسویه‌حساب");

    const checkout = await update({
      kind: "callback",
      text: `pay:final_payment:${reference}`,
    });
    expect(checkout.status).toBe(200);
    expect(checkout.body).toMatchObject({
      view: "checkout",
      quote: {
        order_reference: reference,
        option: "rush",
        total: 801,
        duration: 4,
      },
      funding: {
        amount_due: 400,
        credit_applied: 0,
        external_amount: 400,
      },
    });
    const releases = await client.query(
      `SELECT count(*)::int AS count FROM outbox_outboxwork
       WHERE work_type = 'file_release'
         AND payload->>'order_reference' = $1`,
      [reference],
    );
    expect(releases.rows).toEqual([{ count: 0 }]);
  } finally {
    await client.query(
      "UPDATE access_configuration SET optional_notifications_enabled = TRUE WHERE id = 1",
    );
    await client.end();
  }
}, 60_000);
