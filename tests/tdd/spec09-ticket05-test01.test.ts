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

test("Paid release waits for membership and an inconclusive membership check retries without sending bytes", async () => {
  const state = readHarnessState();
  const senderId = "990501";
  const reference = "delivery-membership-order-990501";
  const persian = /[\u0600-\u06FF]/;
  const fixedNow = "2027-01-10T09:00:00Z";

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
  const clearQueue = () =>
    fetch(`${state.telegramApiBaseUrl}/__control/queue`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ clear: true }),
    });

  let updateId = 990501000;
  const update = async (body: Record<string, unknown>) => {
    const currentUpdateId = updateId++;
    const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${state.botApiToken}`,
        "Content-Type": "application/json",
        "X-Telegram-Sender-Id": senderId,
        "X-Telegram-Update-Id": String(currentUpdateId),
        "Idempotency-Key": `membership-${currentUpdateId}`,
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
       VALUES ($1, $2, 'Membership delivery order 990501', 'Researcher 990501',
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

    const session = await createManagerSession("membership-manager-990501");
    const archivePath = `/admin/orders/order/${orderId}/archive/`;
    const archivePage = await fetchAdminPage(state, archivePath, session);
    const uploaded = await postAdminMultipart(
      state,
      archivePath,
      session,
      archivePage,
      { expected_version: "1", correlation_key: "archive-990501" },
      { field: "archive", name: "delivery.zip", content: validArchive("paper") },
    );
    expect(uploaded.status, uploaded.html.slice(0, 500)).toBe(302);
    const archiveRow = await client.query(
      `SELECT reference, version FROM orders_filereference
       WHERE order_id = $1 AND purpose = 'archive' AND revision_id IS NULL`,
      [orderId],
    );
    const archiveReference = archiveRow.rows[0].reference as string;
    const readyPath = `/admin/orders/order/${orderId}/ready/`;
    const readyPage = await fetchAdminPage(state, readyPath, session);
    const ready = await postAdminForm(state, readyPath, session, readyPage, {
      expected_version: "2",
      correlation_key: "ready-990501",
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
      id: "pre-990501",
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
      telegram_payment_charge_id: "charge-membership-990501",
      provider_payment_charge_id: "provider-membership-990501",
    });
    expect(settled.status).toBe(200);
    expect(settled.body).toMatchObject({ view: "order_detail" });

    const releaseId = (
      await client.query(
        "SELECT id::int AS id FROM outbox_outboxwork WHERE effect_key = $1",
        [`release:${reference}:v2`],
      )
    ).rows[0].id as number;

    await control("PUT", {
      memberships: { [senderId]: { status: "left" } },
    });
    expect((await setClock(fixedNow)).status).toBe(200);
    const dispatch = await runOutbox([
      "dispatch",
      "--queue-url",
      `${state.telegramApiBaseUrl}/__valkey/enqueue`,
      "--lease-seconds",
      "60",
    ]);
    expect(dispatch.code, dispatch.stderr).toBe(0);
    const worker = await runOutbox(["worker", "--work-id", String(releaseId)]);
    expect(worker.code, worker.stderr).toBe(0);

    let telegram = await control("GET");
    expect(telegram.documents).toEqual([]);
    expect(telegram.documentUploads).toEqual([]);
    const waiting = await client.query(
      `SELECT status, outcome, completed_at, failure_reason
       FROM outbox_outboxwork WHERE id = $1`,
      [releaseId],
    );
    expect(waiting.rows[0]).toMatchObject({
      status: "waiting_for_membership",
      outcome: null,
      completed_at: null,
      failure_reason: "channel_membership_required",
    });
    const paidOrder = await client.query(
      "SELECT state FROM orders_order WHERE reference = $1",
      [reference],
    );
    expect(paidOrder.rows[0].state).toBe("paid_awaiting_delivery");
    const deliveries = await client.query(
      "SELECT count(*)::int AS count FROM orders_deliverysend WHERE order_id = $1",
      [orderId],
    );
    expect(deliveries.rows[0].count).toBe(0);

    const denied = await update({
      kind: "callback",
      text: `file:${reference}:${archiveReference}`,
    });
    expect(denied.status).toBe(403);
    expect(denied.body).toMatchObject({
      reason: "channel_membership_required",
      action: "join_channel_and_check",
      join_url: state.publicChannelJoinUrl,
      message: expect.stringMatching(persian),
      button: { action: "check_membership" },
    });

    await control("PUT", {
      memberships: { [senderId]: { mode: "timeout" } },
    });
    await client.query(
      `UPDATE outbox_outboxwork
       SET status = 'pending', failure_reason = '', lease_expires_at = NULL,
           claim_token = NULL
       WHERE id = $1`,
      [releaseId],
    );
    expect((await setClock("2027-01-10T09:05:00Z")).status).toBe(200);
    const retryWorker = await runOutbox([
      "worker",
      "--work-id",
      String(releaseId),
    ]);
    expect(retryWorker.code, retryWorker.stderr).toBe(0);
    telegram = await control("GET");
    expect(telegram.documentUploads).toEqual([]);
    const retried = await client.query(
      `SELECT status, attempt_count, outcome, completed_at, failure_reason,
              next_retry_at
       FROM outbox_outboxwork WHERE id = $1`,
      [releaseId],
    );
    expect(retried.rows[0]).toMatchObject({
      status: "pending",
      attempt_count: 1,
      outcome: null,
      completed_at: null,
      failure_reason: "membership_check_unavailable",
    });
    expect(new Date(retried.rows[0].next_retry_at).getTime()).toBeGreaterThan(
      Date.parse("2027-01-10T09:05:00Z"),
    );
    const stillPaid = await client.query(
      "SELECT state FROM orders_order WHERE reference = $1",
      [reference],
    );
    expect(stillPaid.rows[0].state).toBe("paid_awaiting_delivery");

    await control("PUT", {
      memberships: { [senderId]: { status: "member" } },
    });
    await clearQueue();
    const nextAttempt = new Date(
      new Date(retried.rows[0].next_retry_at).getTime() + 1000,
    ).toISOString();
    expect((await setClock(nextAttempt)).status).toBe(200);
    const redispatch = await runOutbox([
      "dispatch",
      "--queue-url",
      `${state.telegramApiBaseUrl}/__valkey/enqueue`,
      "--lease-seconds",
      "60",
    ]);
    expect(redispatch.code, redispatch.stderr).toBe(0);
    const queued = await control("GET");
    expect(queued.queue).toContainEqual({ work_id: releaseId });
  } finally {
    await client.end();
  }
}, 60_000);
