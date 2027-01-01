import pg from "pg";
import { expect, test } from "vitest";
import {
  createManagerSession,
  fetchAdminPage,
  postAdminForm,
} from "../harness/admin";
import { runOutbox } from "../harness/outbox";
import { readHarnessState } from "../harness/state";

test("Exhausted mirrors stay visible and only an audited Manager retry resends", async () => {
  const state = readHarnessState();
  const senderId = "990204";
  const reference = "mirror-retry-order-990204";
  const pdf = Buffer.from("%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\nRETRY\n%%EOF\n");

  const control = await fetch(`${state.telegramApiBaseUrl}/__control`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      memberships: { [senderId]: { status: "member" } },
      files: { "mirror-retry-doc": pdf.toString("base64") },
    }),
  });
  expect(control.ok).toBe(true);
  const setClock = (now: unknown) =>
    fetch(`${state.telegramApiBaseUrl}/__control/clock`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ now }),
    });
  const setTelegram = (body: Record<string, unknown>) =>
    fetch(`${state.telegramApiBaseUrl}/__control/telegram`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  const controlState = async () =>
    (await fetch(`${state.telegramApiBaseUrl}/__control`)).json();
  expect((await setClock("2027-01-02T10:00:00Z")).status).toBe(200);

  const start = await fetch(`${state.baseUrl}/private/v1/updates/`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${state.botApiToken}`,
      "Content-Type": "application/json",
      "X-Telegram-Sender-Id": senderId,
      "Idempotency-Key": "spec09-mirror-retry-start",
    },
    body: JSON.stringify({
      display_name: "مشتری ۹۹۰۲۰۴",
      chat_type: "private",
      kind: "message",
      text: "/start",
    }),
  });
  expect(start.status).toBe(200);

  const client = new pg.Client({ ...state.database, database: state.database.name });
  await client.connect();
  try {
    const customer = await client.query(
      "SELECT id::int AS id FROM access_customer WHERE telegram_id = $1",
      [senderId],
    );
    const order = await client.query(
      `INSERT INTO orders_order
       (customer_id, reference, title, researcher_name, state, offering, version, accepted_at)
       VALUES ($1, $2, 'Retry order', '', 'paid_awaiting_delivery', 'paper', 1, NOW())
       RETURNING id::int AS id`,
      [customer.rows[0].id, reference],
    );
    const orderId = order.rows[0].id as number;

    const registered = await runOutbox([
      "register-document",
      "--order-reference",
      reference,
      "--file-id",
      "mirror-retry-doc",
      "--file-size",
      String(pdf.length),
      "--purpose",
      "source",
      "--retry-key",
      "retry-mirror",
      "--version",
      "1",
    ]);
    expect(registered.code, registered.stderr).toBe(0);
    const registration = JSON.parse(registered.stdout);
    const workId = registration.work_id as number;
    const mirrorId = registration.mirror_id as number;

    expect((await setTelegram({ mode: "server_error" })).status).toBe(200);
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const worker = await runOutbox(["worker", "--work-id", String(workId)]);
      expect(worker.code, worker.stderr).toBe(0);
      const row = await client.query(
        "SELECT status, attempt_count, next_retry_at FROM outbox_outboxwork WHERE id = $1",
        [workId],
      );
      expect(row.rows[0].attempt_count).toBe(attempt);
      if (attempt < 3) {
        expect(row.rows[0].status).toBe("pending");
        expect(
          (await setClock(new Date(row.rows[0].next_retry_at).toISOString().replace("Z", "+00:00"))).status,
        ).toBe(200);
      }
    }
    const exhausted = await client.query(
      `SELECT status, attempt_count, failure_reason, completed_at
       FROM outbox_outboxwork WHERE id = $1`,
      [workId],
    );
    expect(exhausted.rows[0]).toMatchObject({
      status: "exhausted",
      attempt_count: 3,
      failure_reason: "telegram_server_error",
      completed_at: null,
    });
    const mirror = await client.query(
      `SELECT available, storage_path FROM orders_filereference f
       JOIN orders_documentmirror m ON m.file_reference_id = f.id
       WHERE m.id = $1`,
      [mirrorId],
    );
    expect(mirror.rows[0].available).toBe(true);
    expect((await controlState()).documentUploads).toEqual([]);
    const orderStill = await client.query(
      "SELECT state FROM orders_order WHERE id = $1",
      [orderId],
    );
    expect(orderStill.rows[0].state).toBe("paid_awaiting_delivery");

    const manager = "mirror-retry-manager-990204";
    const session = await createManagerSession(manager);
    const retryPath = `/admin/orders/documentmirror/${mirrorId}/retry/`;
    const list = await fetchAdminPage(state, "/admin/orders/documentmirror/", session);
    expect(list.status).toBe(200);
    expect(list.html).toContain(reference);
    expect(list.html).toContain("exhausted");
    expect(list.html).toContain("telegram_server_error");
    expect(list.html).not.toContain(mirror.rows[0].storage_path);

    expect((await fetchAdminPage(state, retryPath)).status).toBe(302);
    const staffName = "mirror-retry-staff-990204";
    const staffSession = await createManagerSession(staffName);
    await client.query(
      "UPDATE auth_user SET is_superuser = FALSE WHERE username = $1",
      [staffName],
    );
    expect((await fetchAdminPage(state, retryPath, staffSession)).status).toBe(403);
    expect(
      (
        await postAdminForm(
          state,
          retryPath,
          staffSession,
          { status: 200, html: "", csrfToken: "", csrfCookie: "" },
          { correlation_key: "unauthorized-mirror-retry" },
        )
      ).status,
    ).toBe(403);

    const retryPage = await fetchAdminPage(state, retryPath, session);
    expect(retryPage.status).toBe(200);
    expect(retryPage.html).toContain("retry");
    const auditBefore = await client.query(
      `SELECT count(*)::int AS count FROM audit_manageraction
       WHERE operation = 'retry_document_mirror' AND target_id = $1`,
      [String(mirrorId)],
    );
    const correlationKey = "mirror-retry-key-990204";
    const retried = await postAdminForm(state, retryPath, session, retryPage, {
      correlation_key: correlationKey,
    });
    expect(retried.status, retried.html.slice(0, 500)).toBe(302);
    const pending = await client.query(
      `SELECT status, attempt_count, failure_reason, completed_at, next_retry_at
       FROM outbox_outboxwork WHERE id = $1`,
      [workId],
    );
    expect(pending.rows[0]).toMatchObject({
      status: "pending",
      attempt_count: 0,
      failure_reason: "",
      completed_at: null,
    });
    const audit = await client.query(
      `SELECT u.username, a.target_type, a.target_id, a.operation,
              a.correlation_key, a.before, a.after
       FROM audit_manageraction a JOIN auth_user u ON u.id = a.manager_id
       WHERE a.correlation_key = $1`,
      [correlationKey],
    );
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0]).toMatchObject({
      username: manager,
      target_type: "document_mirror",
      target_id: String(mirrorId),
      operation: "retry_document_mirror",
      correlation_key: correlationKey,
    });
    expect(audit.rows[0].before).toMatchObject({
      status: "exhausted",
      attempt_count: 3,
    });
    expect(audit.rows[0].after).toMatchObject({
      status: "pending",
      attempt_count: 0,
    });
    expect(JSON.stringify(audit.rows[0])).not.toContain(
      mirror.rows[0].storage_path,
    );
    expect((await controlState()).documentUploads).toEqual([]);

    expect((await setTelegram({ mode: "success" })).status).toBe(200);
    const worker = await runOutbox(["worker", "--work-id", String(workId)]);
    expect(worker.code, worker.stderr).toBe(0);
    const telegram = await controlState();
    expect(telegram.documentUploads).toHaveLength(1);
    expect(
      Buffer.from(telegram.documentUploads[0].contentBase64, "base64"),
    ).toEqual(pdf);
    expect(telegram.documentUploads[0].chatId).toBe(state.staffChannelId);
    const completed = await client.query(
      `SELECT m.channel_id, m.message_id, w.status, w.outcome
       FROM orders_documentmirror m
       JOIN outbox_outboxwork w ON w.id = m.work_id
       WHERE m.id = $1`,
      [mirrorId],
    );
    expect(completed.rows[0]).toMatchObject({
      channel_id: state.staffChannelId,
      status: "completed",
    });
    expect(completed.rows[0].message_id).toBe(
      completed.rows[0].outcome.message_id,
    );

    const auditCount = await client.query(
      `SELECT count(*)::int AS count FROM audit_manageraction
       WHERE operation = 'retry_document_mirror' AND target_id = $1`,
      [String(mirrorId)],
    );
    expect(auditCount.rows[0].count).toBe(auditBefore.rows[0].count + 1);
    const secondPage = await fetchAdminPage(state, retryPath, session);
    expect(secondPage.status).toBe(200);
    const deniedAgain = await postAdminForm(state, retryPath, session, secondPage, {
      correlation_key: "mirror-retry-again-990204",
    });
    expect(deniedAgain.status).toBe(409);
    expect(deniedAgain.html).toContain("completed");
    const afterDenied = await client.query(
      "SELECT status, attempt_count, completed_at FROM outbox_outboxwork WHERE id = $1",
      [workId],
    );
    expect(afterDenied.rows[0]).toMatchObject({
      status: "completed",
      attempt_count: 1,
    });
    await runOutbox(["worker", "--work-id", String(workId)]);
    expect((await controlState()).documentUploads).toHaveLength(1);
    const auditAfter = await client.query(
      `SELECT count(*)::int AS count FROM audit_manageraction
       WHERE operation = 'retry_document_mirror' AND target_id = $1`,
      [String(mirrorId)],
    );
    expect(auditAfter.rows[0].count).toBe(auditCount.rows[0].count);
  } finally {
    await client.query(
      `DELETE FROM outbox_outboxwork WHERE payload->>'order_reference' = $1`,
      [reference],
    );
    await client.query("DELETE FROM orders_order WHERE reference = $1", [reference]);
    await client.end();
    await setTelegram({ mode: "success" });
    await setClock(null);
  }
}, 90_000);
