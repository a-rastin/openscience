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

test("Replaying recovered uncertain work or retrieving it sends nothing and shows the Manager the duplicate-message risk", async () => {
  const state = readHarnessState();
  const senderId = "990602";
  const reference = "replay-uncertain-order-990602";
  const archiveReference = "archive-replay-990602";
  const fixedNow = "2027-01-16T09:00:00Z";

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

  let updateId = 990602000;
  const update = async (body: Record<string, unknown>) => {
    const currentUpdateId = updateId++;
    const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${state.botApiToken}`,
        "Content-Type": "application/json",
        "X-Telegram-Sender-Id": senderId,
        "X-Telegram-Update-Id": String(currentUpdateId),
        "Idempotency-Key": `replay-${currentUpdateId}`,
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
       VALUES ($1, $2, 'Replay uncertain order', 'Researcher 990602',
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
    const content = Buffer.from("PK\x03\x04replay-uncertain-990602");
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
    expect((await control("GET")).documentUploads).toHaveLength(1);

    const attempt = await client.query(
      `SELECT id::int AS id, status, outcome FROM orders_deliveryattempt
       WHERE order_id = $1`,
      [orderId],
    );
    expect(attempt.rows).toHaveLength(1);
    expect(attempt.rows[0]).toMatchObject({
      status: "uncertain",
      outcome: { state: "uncertain" },
    });
    const attemptId = attempt.rows[0].id as number;

    expect((await setTelegram({ mode: "success" })).status).toBe(200);
    await client.query(
      `UPDATE outbox_outboxwork
       SET status = 'pending', claim_token = 'expired-worker',
           lease_expires_at = '2027-01-16T08:00:00Z'
       WHERE id = $1`,
      [workId],
    );
    expect((await setClock("2027-01-16T09:05:00Z")).status).toBe(200);
    const dispatch = await runOutbox([
      "dispatch",
      "--queue-url",
      `${state.telegramApiBaseUrl}/__valkey/enqueue`,
      "--lease-seconds",
      "60",
    ]);
    expect(dispatch.code, dispatch.stderr).toBe(0);
    const queued = await control("GET");
    expect(queued.queue).toContainEqual({ work_id: workId });
    const replayWorker = await runOutbox([
      "worker",
      "--work-id",
      String(workId),
    ]);
    expect(replayWorker.code, replayWorker.stderr).toBe(0);
    expect((await control("GET")).documentUploads).toHaveLength(1);
    const replayedWork = await client.query(
      `SELECT status, completed_at FROM outbox_outboxwork WHERE id = $1`,
      [workId],
    );
    expect(replayedWork.rows[0]).toEqual({
      status: "uncertain",
      completed_at: null,
    });
    const retained = await client.query(
      `SELECT count(*)::int AS count FROM orders_deliveryattempt
       WHERE order_id = $1`,
      [orderId],
    );
    expect(retained.rows[0].count).toBe(1);

    const retrieval = await update({
      kind: "callback",
      text: `file:${reference}:${archiveReference}`,
    });
    expect(retrieval.status).toBe(503);
    expect((await control("GET")).documentUploads).toHaveLength(1);
    const evidence = await client.query(
      "SELECT count(*)::int AS count FROM orders_deliverysend WHERE order_id = $1",
      [orderId],
    );
    expect(evidence.rows[0].count).toBe(0);

    const session = await createManagerSession("replay-manager-990602");
    const list = await fetchAdminPage(
      state,
      `/admin/orders/deliveryattempt/?q=${reference}`,
      session,
    );
    expect(list.status).toBe(200);
    expect(list.html.toLowerCase()).toContain("uncertain");
    expect(list.html.toLowerCase()).toContain("duplicate");
    const resendPath = `/admin/orders/deliveryattempt/${attemptId}/resend/`;
    const resendPage = await fetchAdminPage(state, resendPath, session);
    expect(resendPage.status).toBe(200);
    expect(resendPage.html.toLowerCase()).toContain("uncertain");
    expect(resendPage.html.toLowerCase()).toContain("duplicate");
    expect(resendPage.html.toLowerCase()).toContain("physical message");
    const post = await postAdminForm(state, resendPath, session, resendPage, {
      correlation_key: "resend-990602",
    });
    expect([302, 409]).toContain(post.status);
  } finally {
    await client.end();
  }
}, 90_000);
