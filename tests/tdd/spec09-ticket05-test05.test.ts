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

test("Sent ZIP matches the Manager upload and confirmed delivery records Telegram evidence and timestamp without replay duplication", async () => {
  const state = readHarnessState();
  const senderId = "990505";
  const reference = "evidence-order-990505";
  const workerNow = "2027-01-14T12:00:00Z";
  const telegramDate = "2027-01-14T10:00:00Z";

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

  let updateId = 990505000;
  const update = async (body: Record<string, unknown>) => {
    const currentUpdateId = updateId++;
    const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${state.botApiToken}`,
        "Content-Type": "application/json",
        "X-Telegram-Sender-Id": senderId,
        "X-Telegram-Update-Id": String(currentUpdateId),
        "Idempotency-Key": `evidence-${currentUpdateId}`,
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
  expect((await setClock(workerNow)).status).toBe(200);
  expect(
    (await setTelegram({ messageDate: telegramDate })).status,
  ).toBe(200);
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
       VALUES ($1, $2, 'Evidence delivery order', 'Researcher 990505',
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
    const session = await createManagerSession("evidence-manager-990505");
    const archivePath = `/admin/orders/order/${orderId}/archive/`;
    const archivePage = await fetchAdminPage(state, archivePath, session);
    const uploaded = await postAdminMultipart(
      state,
      archivePath,
      session,
      archivePage,
      { expected_version: "1", correlation_key: "archive-evidence-990505" },
      { field: "archive", name: "manager-upload.zip", content: archiveBytes },
    );
    expect(uploaded.status, uploaded.html.slice(0, 500)).toBe(302);
    const archive = (
      await client.query(
        `SELECT reference, version FROM orders_filereference
         WHERE order_id = $1 AND purpose = 'archive' AND revision_id IS NULL`,
        [orderId],
      )
    ).rows[0] as { reference: string; version: number };
    expect(archive.version).toBe(2);

    const readyPath = `/admin/orders/order/${orderId}/ready/`;
    const readyPage = await fetchAdminPage(state, readyPath, session);
    const ready = await postAdminForm(state, readyPath, session, readyPage, {
      expected_version: "2",
      correlation_key: "ready-evidence-990505",
    });
    expect(ready.status, ready.html.slice(0, 500)).toBe(302);

    const checkout = await update({
      kind: "callback",
      text: `pay:final_payment:${reference}`,
    });
    expect(checkout.status).toBe(200);
    const payload = checkout.body.invoice.payload as string;
    const approved = await update({
      kind: "pre_checkout_query",
      id: "pre-evidence-990505",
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
      telegram_payment_charge_id: "charge-evidence-990505",
      provider_payment_charge_id: "provider-evidence-990505",
    });
    expect(settled.status).toBe(200);
    const before = await client.query(
      "SELECT state, version FROM orders_order WHERE id = $1",
      [orderId],
    );
    expect(before.rows[0]).toEqual({
      state: "paid_awaiting_delivery",
      version: 2,
    });
    const releaseId = (
      await client.query(
        "SELECT id::int AS id FROM outbox_outboxwork WHERE effect_key = $1",
        [`release:${reference}:v2`],
      )
    ).rows[0].id as number;

    const worker = await runOutbox(["worker", "--work-id", String(releaseId)]);
    expect(worker.code, worker.stderr).toBe(0);
    const telegram = await control("GET");
    expect(telegram.documents).toEqual([]);
    expect(telegram.documentUploads).toHaveLength(1);
    expect(telegram.documentUploads[0].chatId).toBe(senderId);
    expect(
      Buffer.from(telegram.documentUploads[0].contentBase64, "base64"),
    ).toEqual(archiveBytes);

    const after = await client.query(
      "SELECT state, version FROM orders_order WHERE id = $1",
      [orderId],
    );
    expect(after.rows[0]).toEqual({ state: "delivered", version: 2 });
    const evidence = await client.query(
      `SELECT order_id::int AS order_id, file_reference_id::int AS file_reference_id,
              version, recipient_telegram_id, message_id, sent_at
       FROM orders_deliverysend WHERE order_id = $1`,
      [orderId],
    );
    expect(evidence.rows).toHaveLength(1);
    const row = evidence.rows[0];
    expect(row).toMatchObject({
      order_id: orderId,
      version: 2,
      recipient_telegram_id: Number(senderId),
    });
    expect(Number(row.message_id)).toBeGreaterThan(0);
    expect(new Date(row.sent_at).toISOString()).toBe(
      "2027-01-14T10:00:00.000Z",
    );
    const completedWork = await client.query(
      "SELECT status, outcome, completed_at FROM outbox_outboxwork WHERE id = $1",
      [releaseId],
    );
    expect(completedWork.rows[0]).toMatchObject({
      status: "completed",
      outcome: {
        state: "succeeded",
        action: "send_document",
        version: 2,
        recipient_telegram_id: Number(senderId),
        message_id: Number(row.message_id),
        sent_at: "2027-01-14T10:00:00+00:00",
      },
    });
    expect(new Date(completedWork.rows[0].completed_at).toISOString()).toBe(
      "2027-01-14T12:00:00.000Z",
    );

    const replay = await runOutbox(["worker", "--work-id", String(releaseId)]);
    expect(replay.code, replay.stderr).toBe(0);
    const telegramAfter = await control("GET");
    expect(telegramAfter.documentUploads).toHaveLength(1);
    const evidenceAfter = await client.query(
      `SELECT order_id::int AS order_id, file_reference_id::int AS file_reference_id,
              version, recipient_telegram_id, message_id, sent_at
       FROM orders_deliverysend WHERE order_id = $1`,
      [orderId],
    );
    expect(evidenceAfter.rows).toEqual(evidence.rows);
    const orderAfterReplay = await client.query(
      "SELECT state, version FROM orders_order WHERE id = $1",
      [orderId],
    );
    expect(orderAfterReplay.rows[0]).toEqual({ state: "delivered", version: 2 });
    const workAfterReplay = await client.query(
      "SELECT status, outcome, completed_at FROM outbox_outboxwork WHERE id = $1",
      [releaseId],
    );
    expect(workAfterReplay.rows[0]).toEqual(completedWork.rows[0]);
  } finally {
    await client.end();
  }
}, 90_000);
