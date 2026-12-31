import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import { expect, test } from "vitest";
import { startOutbox, runOutbox } from "../harness/outbox";
import { readHarnessState } from "../harness/state";

test("Rejoined Customer retrieves the pending version once while concurrent retrieval and queued release cannot duplicate the initial send", async () => {
  const state = readHarnessState();
  const senderId = "990502";
  const persian = /[\u0600-\u06FF]/;
  let updateId = 990502000;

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
  const update = async (body: Record<string, unknown>) => {
    const currentUpdateId = updateId++;
    const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${state.botApiToken}`,
        "Content-Type": "application/json",
        "X-Telegram-Sender-Id": senderId,
        "X-Telegram-Update-Id": String(currentUpdateId),
        "Idempotency-Key": `retrieve-${currentUpdateId}`,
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
  const buttonsOf = (body: Record<string, unknown>) =>
    Array.isArray(body.buttons)
      ? (body.buttons as Array<{ text?: string; action?: string }>)
      : [];

  await control("PUT", {
    memberships: { [senderId]: { status: "member" } },
  });
  expect((await setClock("2027-01-11T09:00:00Z")).status).toBe(200);
  expect((await update({ kind: "message", text: "/start" })).status).toBe(200);

  const client = new pg.Client({ ...state.database, database: state.database.name });
  await client.connect();
  try {
    const customer = await client.query(
      "SELECT id::int AS id FROM access_customer WHERE telegram_id = $1",
      [senderId],
    );
    const customerId = customer.rows[0].id as number;
    mkdirSync(state.privateDocumentRoot, { recursive: true });

    const seedPaidOrder = async (
      reference: string,
      content: Buffer,
      chargeId: string,
      precheckoutId: string,
    ) => {
      const order = await client.query(
        `INSERT INTO orders_order
           (customer_id, reference, title, researcher_name, offering, state,
            intake_completed, version)
         VALUES ($1, $2, 'Retrieval order', 'Researcher 990502', 'paper',
                 'ready_for_final_payment', TRUE, 2)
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
      const storagePath = join(state.privateDocumentRoot, `${reference}.zip`);
      writeFileSync(storagePath, content);
      const archiveReference = `archive-${reference}`;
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
      const checkout = await update({
        kind: "callback",
        text: `pay:final_payment:${reference}`,
      });
      expect(checkout.status).toBe(200);
      const payload = checkout.body.invoice.payload as string;
      const approved = await update({
        kind: "pre_checkout_query",
        id: precheckoutId,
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
        telegram_payment_charge_id: chargeId,
        provider_payment_charge_id: `provider-${chargeId}`,
      });
      expect(settled.status).toBe(200);
      expect(settled.body).toMatchObject({ view: "order_detail" });
      const releaseId = (
        await client.query(
          "SELECT id::int AS id FROM outbox_outboxwork WHERE effect_key = $1",
          [`release:${reference}:v2`],
        )
      ).rows[0].id as number;
      return { orderId, archiveReference, releaseId };
    };

    const firstReference = "retrieve-rejoin-990502";
    const firstBytes = Buffer.from("PK\x03\x04retrieval-bytes-990502");
    const first = await seedPaidOrder(
      firstReference,
      firstBytes,
      "charge-rejoin-990502",
      "pre-rejoin-990502",
    );
    await control("PUT", {
      memberships: { [senderId]: { status: "left" } },
    });
    expect((await setClock("2027-01-11T09:00:00Z")).status).toBe(200);
    const waitingWorker = await runOutbox([
      "worker",
      "--work-id",
      String(first.releaseId),
    ]);
    expect(waitingWorker.code, waitingWorker.stderr).toBe(0);
    const waiting = await client.query(
      "SELECT status FROM outbox_outboxwork WHERE id = $1",
      [first.releaseId],
    );
    expect(waiting.rows[0].status).toBe("waiting_for_membership");

    await control("PUT", {
      memberships: { [senderId]: { status: "member" } },
    });
    expect((await setClock("2027-01-11T09:01:00Z")).status).toBe(200);
    const detail = await update({
      kind: "callback",
      text: `order:${firstReference}`,
    });
    expect(detail.status).toBe(200);
    const retrievalButton = buttonsOf(detail.body).find((button) =>
      String(button.action ?? "").startsWith("file:"),
    );
    expect(retrievalButton).toBeDefined();
    expect(String(retrievalButton?.text)).toMatch(persian);
    expect(retrievalButton?.action).toBe(
      `file:${firstReference}:${first.archiveReference}`,
    );

    const retrieved = await update({
      kind: "callback",
      text: retrievalButton!.action!,
    });
    expect(retrieved.status, JSON.stringify(retrieved.body)).toBe(200);
    expect(retrieved.body).toMatchObject({
      message: expect.stringMatching(persian),
    });
    let telegram = await control("GET");
    expect(telegram.documentUploads).toHaveLength(1);
    expect(telegram.documentUploads[0].chatId).toBe(senderId);
    expect(
      Buffer.from(telegram.documentUploads[0].contentBase64, "base64"),
    ).toEqual(firstBytes);
    expect(telegram.calls.at(-1)).toEqual({
      chatId: state.publicChannelId,
      userId: senderId,
    });
    const deliveredOrder = await client.query(
      "SELECT state, version FROM orders_order WHERE reference = $1",
      [firstReference],
    );
    expect(deliveredOrder.rows[0]).toEqual({ state: "delivered", version: 2 });
    const evidence = await client.query(
      `SELECT version, recipient_telegram_id, message_id, sent_at
       FROM orders_deliverysend WHERE order_id = $1`,
      [first.orderId],
    );
    expect(evidence.rows).toHaveLength(1);
    expect(Number(evidence.rows[0].recipient_telegram_id)).toBe(Number(senderId));
    expect(evidence.rows[0].version).toBe(2);

    const secondReference = "retrieve-concurrent-990502";
    const secondBytes = Buffer.from("PK\x03\x04concurrent-bytes-990502");
    const second = await seedPaidOrder(
      secondReference,
      secondBytes,
      "charge-concurrent-990502",
      "pre-concurrent-990502",
    );
    await control("PUT", {
      memberships: { [senderId]: { status: "member" } },
    });
    expect((await setClock("2027-01-11T09:02:00Z")).status).toBe(200);
    expect((await setTelegram({ sendDelayMs: 1200 })).status).toBe(200);
    const runningWorker = startOutbox([
      "worker",
      "--work-id",
      String(second.releaseId),
    ]);
    const deadline = Date.now() + 5000;
    while (
      (await control("GET")).inFlight < 1 &&
      Date.now() < deadline
    ) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect((await control("GET")).inFlight).toBe(1);
    const concurrentRetrieval = await update({
      kind: "callback",
      text: `file:${secondReference}:${second.archiveReference}`,
    });
    expect(concurrentRetrieval.status).toBe(200);
    const workerResult = await runningWorker.done;
    expect(workerResult.code, workerResult.stderr).toBe(0);
    telegram = await control("GET");
    expect(telegram.documentUploads).toHaveLength(1);
    expect(telegram.documentUploads[0].chatId).toBe(senderId);
    expect(
      Buffer.from(telegram.documentUploads[0].contentBase64, "base64"),
    ).toEqual(secondBytes);
    const secondEvidence = await client.query(
      "SELECT count(*)::int AS count FROM orders_deliverysend WHERE order_id = $1",
      [second.orderId],
    );
    expect(secondEvidence.rows[0].count).toBe(1);
    await setTelegram({ sendDelayMs: 0 });
  } finally {
    await client.end();
  }
}, 90_000);
