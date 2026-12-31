import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import { expect, test } from "vitest";
import {
  createManagerSession,
  fetchAdminPage,
  postAdminForm,
} from "../harness/admin";
import { runOutbox } from "../harness/outbox";
import { readHarnessState } from "../harness/state";

test("Unauthorized resend is denied and racing authorized resends confirm once with a redacted audit while retaining the uncertain attempt", async () => {
  const state = readHarnessState();
  const senderId = "990603";
  const reference = "race-resend-order-990603";
  const archiveReference = "archive-race-990603";
  const fixedNow = "2027-01-17T09:00:00Z";

  const control = async (method: string, body?: unknown) => {
    const response = await fetch(`${state.telegramApiBaseUrl}/__control`, {
      method,
      headers:
        body === undefined
          ? undefined
          : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    expect(response.status).toBe(200);
    return response.json();
  };
  const setClock = (now: string) =>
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

  let updateId = 990603000;
  const update = async (body: Record<string, unknown>) => {
    const currentUpdateId = updateId++;
    const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${state.botApiToken}`,
        "Content-Type": "application/json",
        "X-Telegram-Sender-Id": senderId,
        "X-Telegram-Update-Id": String(currentUpdateId),
        "Idempotency-Key": `race-${currentUpdateId}`,
      },
      body: JSON.stringify({
        update_id: currentUpdateId,
        display_name: `مشتری ${senderId}`,
        chat_type: "private",
        ...body,
      }),
    });
    return { status: response.status, body: await response.json() };
  };

  await control("PUT", {
    memberships: { [senderId]: { status: "member" } },
  });
  expect((await setClock(fixedNow)).status).toBe(200);
  expect(
    (await setTelegram({ messageDate: "2027-01-17T10:00:00Z" })).status,
  ).toBe(200);
  expect((await update({ kind: "message", text: "/start" })).status).toBe(200);

  const client = new pg.Client({
    ...state.database,
    database: state.database.name,
  });
  await client.connect();
  try {
    const customer = await client.query(
      "SELECT id::int AS id FROM access_customer WHERE telegram_id = $1",
      [senderId],
    );
    const customerId = customer.rows[0].id as number;
    const order = await client.query(
      `INSERT INTO orders_order
         (customer_id, reference, title, researcher_name, offering, state,
          intake_completed, version)
       VALUES ($1, $2, 'Race resend order', 'Researcher 990603',
               'paper', 'paid_awaiting_delivery', TRUE, 2)
       RETURNING id::int AS id`,
      [customerId, reference],
    );
    const orderId = order.rows[0].id as number;
    const quote = await client.query(
      `INSERT INTO quotes_quote (order_id, option, total, duration)
       VALUES ($1, 'standard', 400, 4)
       RETURNING id::int AS id`,
      [orderId],
    );
    await client.query(
      `INSERT INTO payments_paymentobligation (quote_id, kind, amount, status)
       VALUES ($1, 'deposit', 200, 'paid'), ($1, 'final_payment', 200, 'paid')`,
      [quote.rows[0].id],
    );
    const content = Buffer.from("PK\x03\x04race-resend-990603");
    mkdirSync(state.privateDocumentRoot, { recursive: true });
    const storagePath = join(state.privateDocumentRoot, archiveReference);
    writeFileSync(storagePath, content);
    await client.query(
      `INSERT INTO orders_filereference
         (order_id, reference, purpose, available, storage_path, checksum,
          size, version)
       VALUES ($1, $2, 'archive', TRUE, $3, $4, $5, 2)`,
      [
        orderId,
        archiveReference,
        storagePath,
        createHash("sha256").update(content).digest("hex"),
        content.length,
      ],
    );
    const payload = JSON.stringify({
      order_reference: reference,
      telegram_id: Number(senderId),
      document_reference: archiveReference,
    });
    const work = await client.query(
      `INSERT INTO outbox_outboxwork
         (work_type, status, effect_key, target_version, payload, attempt_count,
          verification_attempt_count, next_retry_at, failure_reason, created_at)
       VALUES ('file_release', 'pending', $1, 2, $2::jsonb, 0, 0, $3, '', $3)
       RETURNING id::int AS id`,
      [`release:${reference}:v2`, payload, fixedNow],
    );
    const workId = work.rows[0].id as number;

    expect((await setTelegram({ mode: "drop_after_act" })).status).toBe(200);
    const worker = await runOutbox(["worker", "--work-id", String(workId)]);
    expect(worker.code, worker.stderr).toBe(0);
    const originalAttempt = (
      await client.query(
        `SELECT id::int AS id FROM orders_deliveryattempt WHERE order_id = $1`,
        [orderId],
      )
    ).rows[0] as { id: number };
    const resendPath = `/admin/orders/deliveryattempt/${originalAttempt.id}/resend/`;

    const anonymous = await fetch(`${state.baseUrl}${resendPath}`, {
      method: "POST",
      redirect: "manual",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: "correlation_key=anon-990603",
    });
    expect([302, 403]).toContain(anonymous.status);
    expect((await control("GET")).documentUploads).toHaveLength(1);
    expect(
      (
        await client.query(
          "SELECT count(*)::int AS count FROM audit_manageraction WHERE target_type = 'delivery_attempt' AND target_id = $1",
          [String(originalAttempt.id)],
        )
      ).rows[0].count,
    ).toBe(0);

    expect((await setTelegram({ mode: "success" })).status).toBe(200);
    expect((await setTelegram({ sendDelayMs: 400 })).status).toBe(200);
    const sessionA = await createManagerSession("race-manager-a-990603");
    const sessionB = await createManagerSession("race-manager-b-990603");
    const pageA = await fetchAdminPage(state, resendPath, sessionA);
    const pageB = await fetchAdminPage(state, resendPath, sessionB);
    expect(pageA.status).toBe(200);
    expect(pageB.status).toBe(200);
    const results = await Promise.all([
      postAdminForm(state, resendPath, sessionA, pageA, {
        correlation_key: "race-resend-a-990603",
      }),
      postAdminForm(state, resendPath, sessionB, pageB, {
        correlation_key: "race-resend-b-990603",
      }),
    ]);
    expect(results.map((result) => result.status).sort()).toEqual([302, 409]);
    await setTelegram({ sendDelayMs: 0 });

    const telegram = await control("GET");
    expect(telegram.documentUploads).toHaveLength(2);
    const attempts = await client.query(
      `SELECT id::int AS id, status, kind, message_id, sent_at,
              source_attempt_id::int AS source_attempt_id
       FROM orders_deliveryattempt WHERE order_id = $1 ORDER BY id`,
      [orderId],
    );
    expect(attempts.rows).toHaveLength(2);
    expect(attempts.rows[0]).toMatchObject({
      id: originalAttempt.id,
      status: "uncertain",
      message_id: null,
      sent_at: null,
    });
    expect(attempts.rows[1]).toMatchObject({
      status: "confirmed",
      kind: "resend",
      source_attempt_id: originalAttempt.id,
    });
    expect(new Date(attempts.rows[1].sent_at).toISOString()).toBe(
      "2027-01-17T10:00:00.000Z",
    );
    const sends = await client.query(
      "SELECT count(*)::int AS count FROM orders_deliverysend WHERE order_id = $1",
      [orderId],
    );
    expect(sends.rows[0].count).toBe(1);

    const audits = await client.query(
      `SELECT operation, target_type, target_id, before, after
       FROM audit_manageraction
       WHERE target_type = 'delivery_attempt' AND target_id = $1`,
      [String(originalAttempt.id)],
    );
    expect(audits.rows).toHaveLength(1);
    expect(audits.rows[0]).toMatchObject({
      operation: "resend_delivery_attempt",
      target_type: "delivery_attempt",
      target_id: String(originalAttempt.id),
    });
    expect(audits.rows[0].before).toMatchObject({
      order_reference: reference,
      version: 2,
      status: "uncertain",
    });
    expect(audits.rows[0].after).toMatchObject({
      order_reference: reference,
      version: 2,
      status: "confirmed",
    });
    const serializedAudit = JSON.stringify(audits.rows[0]);
    expect(serializedAudit).not.toContain(storagePath);
    expect(serializedAudit).not.toContain("PK\\x03\\x04");
    expect(serializedAudit).not.toContain("checksum");
  } finally {
    await client.end();
  }
}, 90_000);
