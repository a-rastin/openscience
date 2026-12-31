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

test("Definite send failure keeps paid release pending without evidence and a failed staff mirror does not block Customer delivery", async () => {
  const state = readHarnessState();
  const senderId = "990504";
  const reference = "failure-order-990504";
  const fixedNow = "2027-01-13T09:00:00Z";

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

  let updateId = 990504000;
  const update = async (body: Record<string, unknown>) => {
    const currentUpdateId = updateId++;
    const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${state.botApiToken}`,
        "Content-Type": "application/json",
        "X-Telegram-Sender-Id": senderId,
        "X-Telegram-Update-Id": String(currentUpdateId),
        "Idempotency-Key": `failure-${currentUpdateId}`,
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

  const client = new pg.Client({ ...state.database, database: state.database.name });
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
       VALUES ($1, $2, 'Failure delivery order', 'Researcher 990504',
               'paper', 'accepted', TRUE, 1)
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
       VALUES ($1, 'deposit', 200, 'paid'), ($1, 'final_payment', 200, 'unpaid')`,
      [quote.rows[0].id],
    );
    const archiveBytes = validArchive("paper");
    const session = await createManagerSession("failure-manager-990504");
    const archivePath = `/admin/orders/order/${orderId}/archive/`;
    const archivePage = await fetchAdminPage(state, archivePath, session);
    const uploaded = await postAdminMultipart(
      state,
      archivePath,
      session,
      archivePage,
      { expected_version: "1", correlation_key: "archive-failure-990504" },
      {
        field: "archive",
        name: "delivery.zip",
        content: archiveBytes,
      },
    );
    expect(uploaded.status, uploaded.html.slice(0, 500)).toBe(302);
    const archive = (
      await client.query(
        `SELECT reference, version FROM orders_filereference
         WHERE order_id = $1 AND purpose = 'archive' AND revision_id IS NULL`,
        [orderId],
      )
    ).rows[0] as { reference: string; version: number };

    const mirrorWorkId = (
      await client.query(
        `SELECT id::int AS id FROM outbox_outboxwork
         WHERE work_type = 'document_mirror'
           AND payload->>'document_reference' = $1`,
        [archive.reference],
      )
    ).rows[0].id as number;
    expect((await setTelegram({ mode: "server_error" })).status).toBe(200);
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const mirrorWorker = await runOutbox([
        "worker",
        "--work-id",
        String(mirrorWorkId),
      ]);
      expect(mirrorWorker.code, mirrorWorker.stderr).toBe(0);
      const row = await client.query(
        "SELECT status, next_retry_at FROM outbox_outboxwork WHERE id = $1",
        [mirrorWorkId],
      );
      if (attempt < 3) {
        expect(row.rows[0].status).toBe("pending");
        expect(
          (
            await setClock(
              new Date(row.rows[0].next_retry_at).toISOString(),
            )
          ).status,
        ).toBe(200);
      }
    }
    const exhaustedMirror = await client.query(
      "SELECT status, attempt_count, failure_reason FROM outbox_outboxwork WHERE id = $1",
      [mirrorWorkId],
    );
    expect(exhaustedMirror.rows[0]).toEqual({
      status: "exhausted",
      attempt_count: 3,
      failure_reason: "telegram_server_error",
    });
    expect((await control("GET")).documentUploads).toEqual([]);

    expect((await setClock(fixedNow)).status).toBe(200);
    expect((await setTelegram({ mode: "success" })).status).toBe(200);
    const readyPath = `/admin/orders/order/${orderId}/ready/`;
    const readyPage = await fetchAdminPage(state, readyPath, session);
    const ready = await postAdminForm(state, readyPath, session, readyPage, {
      expected_version: "2",
      correlation_key: "ready-failure-990504",
    });
    expect(ready.status, ready.html.slice(0, 500)).toBe(302);
    const noticeId = (
      await client.query(
        `SELECT id::int AS id FROM outbox_outboxwork
         WHERE work_type = 'notification'
           AND payload->>'order_reference' = $1`,
        [reference],
      )
    ).rows[0].id as number;
    const noticeWorker = await runOutbox([
      "worker",
      "--work-id",
      String(noticeId),
    ]);
    expect(noticeWorker.code, noticeWorker.stderr).toBe(0);

    const checkout = await update({
      kind: "callback",
      text: `pay:final_payment:${reference}`,
    });
    expect(checkout.status).toBe(200);
    const payload = checkout.body.invoice.payload as string;
    const approved = await update({
      kind: "pre_checkout_query",
      id: "pre-failure-990504",
      currency: "XTR",
      total_amount: 200,
      invoice_payload: payload,
    });
    expect(approved.body).toEqual({ ok: true });
    const settled = await update({
      kind: "successful_payment",
      currency: "XTR",
      total_amount: 200,
      invoice_payload: payload,
      telegram_payment_charge_id: "charge-failure-990504",
      provider_payment_charge_id: "provider-failure-990504",
    });
    expect(settled.status).toBe(200);
    const releaseId = (
      await client.query(
        "SELECT id::int AS id FROM outbox_outboxwork WHERE effect_key = $1",
        [`release:${reference}:v2`],
      )
    ).rows[0].id as number;

    expect((await setTelegram({ mode: "confirmed_failure" })).status).toBe(200);
    const failedWorker = await runOutbox([
      "worker",
      "--work-id",
      String(releaseId),
    ]);
    expect(failedWorker.code, failedWorker.stderr).toBe(0);
    const failed = await client.query(
      `SELECT status, outcome, attempt_count, completed_at, failure_reason,
              next_retry_at
       FROM outbox_outboxwork WHERE id = $1`,
      [releaseId],
    );
    expect(failed.rows[0]).toMatchObject({
      status: "pending",
      outcome: null,
      attempt_count: 1,
      completed_at: null,
      failure_reason: "telegram_rejected",
    });
    const failedOrder = await client.query(
      "SELECT state FROM orders_order WHERE reference = $1",
      [reference],
    );
    expect(failedOrder.rows[0].state).toBe("paid_awaiting_delivery");
    const failedEvidence = await client.query(
      "SELECT count(*)::int AS count FROM orders_deliverysend WHERE order_id = $1",
      [orderId],
    );
    expect(failedEvidence.rows[0].count).toBe(0);
    let telegram = await control("GET");
    expect(telegram.documentUploads).toEqual([]);

    expect((await setTelegram({ mode: "success" })).status).toBe(200);
    const retryAt = new Date(
      new Date(failed.rows[0].next_retry_at).getTime() + 1000,
    ).toISOString();
    expect((await setClock(retryAt)).status).toBe(200);
    const retriedWorker = await runOutbox([
      "worker",
      "--work-id",
      String(releaseId),
    ]);
    expect(retriedWorker.code, retriedWorker.stderr).toBe(0);
    telegram = await control("GET");
    expect(telegram.documentUploads).toHaveLength(1);
    expect(telegram.documentUploads[0].chatId).toBe(senderId);
    expect(
      Buffer.from(telegram.documentUploads[0].contentBase64, "base64"),
    ).toEqual(archiveBytes);
    const delivered = await client.query(
      "SELECT status, outcome, attempt_count, completed_at FROM outbox_outboxwork WHERE id = $1",
      [releaseId],
    );
    expect(delivered.rows[0]).toMatchObject({
      status: "completed",
      attempt_count: 1,
      outcome: { state: "succeeded", action: "send_document" },
    });
    const deliveredOrder = await client.query(
      "SELECT state FROM orders_order WHERE reference = $1",
      [reference],
    );
    expect(deliveredOrder.rows[0].state).toBe("delivered");
    const mirrorStillExhausted = await client.query(
      "SELECT status FROM outbox_outboxwork WHERE id = $1",
      [mirrorWorkId],
    );
    expect(mirrorStillExhausted.rows[0].status).toBe("exhausted");
  } finally {
    await client.end();
  }
}, 90_000);
