import { createHash } from "node:crypto";
import { mkdirSync, unlinkSync, writeFileSync } from "node:fs";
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

test("Controlled resend and Customer redelivery repeat release checks for departure, tampering and deletion then send retained bytes unchanged", async () => {
  const state = readHarnessState();
  const senderId = "990604";
  const reference = "checks-redelivery-order-990604";
  const archiveReference = "archive-checks-990604";
  const fixedNow = "2027-01-18T09:00:00Z";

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

  let updateId = 990604000;
  const update = async (body: Record<string, unknown>) => {
    const currentUpdateId = updateId++;
    const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${state.botApiToken}`,
        "Content-Type": "application/json",
        "X-Telegram-Sender-Id": senderId,
        "X-Telegram-Update-Id": String(currentUpdateId),
        "Idempotency-Key": `checks-${currentUpdateId}`,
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
  const resetMembership = async (status: string) => {
    await control("PUT", { memberships: { [senderId]: { status } } });
    expect((await setClock(fixedNow)).status).toBe(200);
    expect(
      (await setTelegram({ messageDate: "2027-01-18T10:00:00Z" })).status,
    ).toBe(200);
  };

  await resetMembership("member");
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
       VALUES ($1, $2, 'Release checks order', 'Researcher 990604',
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
    const content = Buffer.from("PK\x03\x04retained-bytes-990604");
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
    const attempt = (
      await client.query(
        `SELECT id::int AS id FROM orders_deliveryattempt WHERE order_id = $1`,
        [orderId],
      )
    ).rows[0] as { id: number };
    const resendPath = `/admin/orders/deliveryattempt/${attempt.id}/resend/`;
    const session = await createManagerSession("checks-manager-990604");

    const postResend = async (key: string) => {
      const page = await fetchAdminPage(state, resendPath, session);
      expect(page.status).toBe(200);
      return postAdminForm(state, resendPath, session, page, {
        correlation_key: key,
      });
    };

    await resetMembership("left");
    const departedResend = await postResend("resend-departed-990604");
    expect(departedResend.status).toBe(409);
    expect((await control("GET")).documentUploads).toHaveLength(0);

    await resetMembership("member");
    writeFileSync(storagePath, Buffer.from("PK\x03\x04tampered-990604"));
    const tamperedResend = await postResend("resend-tampered-990604");
    expect(tamperedResend.status).toBe(409);
    expect((await control("GET")).documentUploads).toHaveLength(0);

    unlinkSync(storagePath);
    const deletedResend = await postResend("resend-deleted-990604");
    expect(deletedResend.status).toBe(409);
    expect((await control("GET")).documentUploads).toHaveLength(0);
    const attemptsBeforeSuccess = await client.query(
      "SELECT count(*)::int AS count FROM orders_deliveryattempt WHERE order_id = $1",
      [orderId],
    );
    expect(attemptsBeforeSuccess.rows[0].count).toBe(1);
    const auditBeforeSuccess = await client.query(
      "SELECT count(*)::int AS count FROM audit_manageraction WHERE target_type = 'delivery_attempt' AND target_id = $1",
      [String(attempt.id)],
    );
    expect(auditBeforeSuccess.rows[0].count).toBe(0);

    writeFileSync(storagePath, content);
    const resend = await postResend("resend-restored-990604");
    expect(resend.status).toBe(302);
    let telegram = await control("GET");
    expect(telegram.documentUploads).toHaveLength(1);
    expect(
      Buffer.from(telegram.documentUploads[0].contentBase64, "base64"),
    ).toEqual(content);

    await resetMembership("left");
    const departedRedelivery = await update({
      kind: "callback",
      text: `file:${reference}:${archiveReference}`,
    });
    expect(departedRedelivery.status).toBe(403);
    expect(departedRedelivery.body).toMatchObject({
      reason: "channel_membership_required",
    });
    expect((await control("GET")).documentUploads).toHaveLength(0);

    await resetMembership("member");
    expect((await setTelegram({ messageDate: "2027-01-18T11:00:00Z" })).status).toBe(200);
    writeFileSync(storagePath, Buffer.from("PK\x03\x04tampered-again-990604"));
    const tamperedRedelivery = await update({
      kind: "callback",
      text: `file:${reference}:${archiveReference}`,
    });
    expect(tamperedRedelivery.status).toBe(409);
    expect((await control("GET")).documentUploads).toHaveLength(0);

    unlinkSync(storagePath);
    const deletedRedelivery = await update({
      kind: "callback",
      text: `file:${reference}:${archiveReference}`,
    });
    expect(deletedRedelivery.status).toBe(409);
    expect((await control("GET")).documentUploads).toHaveLength(0);

    writeFileSync(storagePath, content);
    const redelivery = await update({
      kind: "callback",
      text: `file:${reference}:${archiveReference}`,
    });
    expect(redelivery.status, JSON.stringify(redelivery.body)).toBe(200);
    telegram = await control("GET");
    expect(telegram.documentUploads).toHaveLength(1);
    expect(
      Buffer.from(telegram.documentUploads[0].contentBase64, "base64"),
    ).toEqual(content);

    const attempts = await client.query(
      `SELECT status, kind FROM orders_deliveryattempt
       WHERE order_id = $1 ORDER BY id`,
      [orderId],
    );
    expect(attempts.rows).toEqual([
      { status: "uncertain", kind: "initial" },
      { status: "confirmed", kind: "resend" },
      { status: "confirmed", kind: "redelivery" },
    ]);
    const sends = await client.query(
      "SELECT count(*)::int AS count FROM orders_deliverysend WHERE order_id = $1",
      [orderId],
    );
    expect(sends.rows[0].count).toBe(2);
  } finally {
    await client.end();
  }
}, 90_000);
