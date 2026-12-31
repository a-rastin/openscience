import { createHash } from "node:crypto";
import { mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import { expect, test } from "vitest";
import { runOutbox } from "../harness/outbox";
import { readHarnessState } from "../harness/state";

test("Release and retrieval reject unauthorized, mismatched, unpaid, non-delivery, unavailable and tampered files without sending bytes", async () => {
  const state = readHarnessState();
  const senderId = "990503";
  const foreignId = "990504";
  const persian = /[\u0600-\u06FF]/;
  let updateId = 990503000;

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
  const update = async (
    sender: string,
    body: Record<string, unknown>,
  ) => {
    const currentUpdateId = updateId++;
    const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${state.botApiToken}`,
        "Content-Type": "application/json",
        "X-Telegram-Sender-Id": sender,
        "X-Telegram-Update-Id": String(currentUpdateId),
        "Idempotency-Key": `reject-${currentUpdateId}`,
      },
      body: JSON.stringify({
        update_id: currentUpdateId,
        display_name: `مشتری ${sender}`,
        chat_type: "private",
        ...body,
      }),
    });
    return { status: response.status, body: await response.json() };
  };

  await control("PUT", {
    memberships: {
      [senderId]: { status: "member" },
      [foreignId]: { status: "member" },
    },
  });
  expect((await setClock("2027-01-12T09:00:00Z")).status).toBe(200);
  expect((await update(senderId, { kind: "message", text: "/start" })).status).toBe(200);
  expect((await update(foreignId, { kind: "message", text: "/start" })).status).toBe(200);

  const client = new pg.Client({ ...state.database, database: state.database.name });
  await client.connect();
  try {
    const customers = await client.query(
      "SELECT id::int AS id, telegram_id FROM access_customer WHERE telegram_id = ANY($1)",
      [[senderId, foreignId]],
    );
    const owner = customers.rows.find((row) => String(row.telegram_id) === senderId);
    const foreign = customers.rows.find((row) => String(row.telegram_id) === foreignId);
    const ownerId = owner.id as number;
    const foreignIdPk = foreign.id as number;
    mkdirSync(state.privateDocumentRoot, { recursive: true });

    const makeOrder = async (
      suffix: string,
      *,
      stateValue = "paid_awaiting_delivery",
      version = 1,
      finalStatus = "paid",
      customerPk = ownerId,
    ) => {
      const reference = `reject-${suffix}-990503`;
      const order = await client.query(
        `INSERT INTO orders_order
           (customer_id, reference, title, researcher_name, offering, state,
            intake_completed, version)
         VALUES ($1, $2, 'Rejection order', 'Researcher 990503', 'paper',
                 $3, TRUE, $4)
         RETURNING id::int AS id`,
        [customerPk, reference, stateValue, version],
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
         VALUES ($1, 'deposit', 200, 'paid'), ($1, 'final_payment', 200, $2)`,
        [quote.rows[0].id, finalStatus],
      );
      return { orderId, reference };
    };

    const makeFile = async (
      orderId: number,
      reference: string,
      content: Buffer,
      *,
      purpose = "archive",
      available = true,
      version = 1,
      checksum = createHash("sha256").update(content).digest("hex"),
      missing = false,
    ) => {
      const storagePath = join(state.privateDocumentRoot, reference);
      if (!missing) writeFileSync(storagePath, content);
      await client.query(
        `INSERT INTO orders_filereference
           (order_id, reference, purpose, available, storage_path, checksum,
            size, version)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [
          orderId,
          reference,
          purpose,
          available,
          storagePath,
          checksum,
          content.length,
          version,
        ],
      );
      return storagePath;
    };

    const queueWork = async (
      effectKey: string,
      reference: string,
      targetVersion: number,
      payload: Record<string, unknown>,
    ) => {
      const result = await client.query(
        `INSERT INTO outbox_outboxwork
           (work_type, status, effect_key, target_version, payload,
            attempt_count, next_retry_at, failure_reason, created_at)
         VALUES ('file_release', 'pending', $1, $2, $3::jsonb, 0, NOW(), '', NOW())
         RETURNING id::int AS id`,
        [effectKey, targetVersion, JSON.stringify(payload)],
      );
      return result.rows[0].id as number;
    };

    const runWorker = async (workId: number) => {
      const result = await runOutbox(["worker", "--work-id", String(workId)]);
      expect(result.code, result.stderr).toBe(0);
    };

    const bytes = Buffer.from("PK\x03\x04rejection-archive-990503");

    const wrongOwner = await makeOrder("wrong-owner");
    await makeFile(wrongOwner.orderId, "reject-wrong-owner-doc", bytes);
    const wrongOwnerWork = await queueWork(
      "reject:wrong-owner:990503",
      wrongOwner.reference,
      1,
      {
        order_reference: wrongOwner.reference,
        telegram_id: Number(foreignId),
        document_reference: "reject-wrong-owner-doc",
      },
    );
    await runWorker(wrongOwnerWork);
    let workRow = await client.query(
      "SELECT status, outcome FROM outbox_outboxwork WHERE id = $1",
      [wrongOwnerWork],
    );
    expect(workRow.rows[0]).toMatchObject({
      status: "skipped",
      outcome: { state: "skipped", reason: "release_ineligible" },
    });

    const wrongOrder = await makeOrder("wrong-order");
    const otherOrder = await makeOrder("other-order");
    await makeFile(otherOrder.orderId, "reject-other-order-doc", bytes);
    const wrongOrderWork = await queueWork(
      "reject:wrong-order:990503",
      wrongOrder.reference,
      1,
      {
        order_reference: wrongOrder.reference,
        telegram_id: Number(senderId),
        document_reference: "reject-other-order-doc",
      },
    );
    await runWorker(wrongOrderWork);
    workRow = await client.query(
      "SELECT status, outcome FROM outbox_outboxwork WHERE id = $1",
      [wrongOrderWork],
    );
    expect(workRow.rows[0]).toMatchObject({
      status: "skipped",
      outcome: { state: "skipped", reason: "release_ineligible" },
    });

    const wrongVersion = await makeOrder("wrong-version", { version: 1 });
    await makeFile(wrongVersion.orderId, "reject-wrong-version-doc", bytes, {
      version: 1,
    });
    const wrongVersionWork = await queueWork(
      "reject:wrong-version:990503",
      wrongVersion.reference,
      2,
      {
        order_reference: wrongVersion.reference,
        telegram_id: Number(senderId),
        document_reference: "reject-wrong-version-doc",
      },
    );
    await runWorker(wrongVersionWork);
    workRow = await client.query(
      "SELECT status, outcome FROM outbox_outboxwork WHERE id = $1",
      [wrongVersionWork],
    );
    expect(workRow.rows[0]).toMatchObject({
      status: "skipped",
      outcome: { state: "skipped", reason: "target_version_changed" },
    });

    const unpaid = await makeOrder("unpaid", { finalStatus: "unpaid" });
    await makeFile(unpaid.orderId, "reject-unpaid-doc", bytes);
    const unpaidWork = await queueWork(
      "reject:unpaid:990503",
      unpaid.reference,
      1,
      {
        order_reference: unpaid.reference,
        telegram_id: Number(senderId),
        document_reference: "reject-unpaid-doc",
      },
    );
    await runWorker(unpaidWork);
    workRow = await client.query(
      "SELECT status, outcome FROM outbox_outboxwork WHERE id = $1",
      [unpaidWork],
    );
    expect(workRow.rows[0]).toMatchObject({
      status: "skipped",
      outcome: { state: "skipped", reason: "release_ineligible" },
    });

    const nonDelivery = await makeOrder("non-delivery");
    await makeFile(nonDelivery.orderId, "reject-source-doc", bytes, {
      purpose: "source",
    });
    const nonDeliveryWork = await queueWork(
      "reject:non-delivery:990503",
      nonDelivery.reference,
      1,
      {
        order_reference: nonDelivery.reference,
        telegram_id: Number(senderId),
        document_reference: "reject-source-doc",
      },
    );
    await runWorker(nonDeliveryWork);
    workRow = await client.query(
      "SELECT status, outcome FROM outbox_outboxwork WHERE id = $1",
      [nonDeliveryWork],
    );
    expect(workRow.rows[0]).toMatchObject({
      status: "skipped",
      outcome: { state: "skipped", reason: "release_ineligible" },
    });

    const unavailable = await makeOrder("unavailable");
    await makeFile(unavailable.orderId, "reject-unavailable-doc", bytes, {
      available: false,
    });
    const unavailableWork = await queueWork(
      "reject:unavailable:990503",
      unavailable.reference,
      1,
      {
        order_reference: unavailable.reference,
        telegram_id: Number(senderId),
        document_reference: "reject-unavailable-doc",
      },
    );
    await runWorker(unavailableWork);
    workRow = await client.query(
      "SELECT status, outcome, completed_at FROM outbox_outboxwork WHERE id = $1",
      [unavailableWork],
    );
    expect(workRow.rows[0].status).toBe("pending");
    expect(workRow.rows[0].completed_at).toBeNull();

    const deleted = await makeOrder("deleted");
    const deletedPath = await makeFile(deleted.orderId, "reject-deleted-doc", bytes);
    unlinkSync(deletedPath);
    const deletedWork = await queueWork(
      "reject:deleted:990503",
      deleted.reference,
      1,
      {
        order_reference: deleted.reference,
        telegram_id: Number(senderId),
        document_reference: "reject-deleted-doc",
      },
    );
    await runWorker(deletedWork);
    workRow = await client.query(
      "SELECT status, outcome FROM outbox_outboxwork WHERE id = $1",
      [deletedWork],
    );
    expect(workRow.rows[0]).toMatchObject({
      status: "skipped",
      outcome: { state: "skipped", reason: "release_archive_unavailable" },
    });

    const tampered = await makeOrder("tampered");
    const tamperedPath = await makeFile(tampered.orderId, "reject-tampered-doc", bytes);
    const tamperedWork = await queueWork(
      "reject:tampered:990503",
      tampered.reference,
      1,
      {
        order_reference: tampered.reference,
        telegram_id: Number(senderId),
        document_reference: "reject-tampered-doc",
      },
    );
    writeFileSync(tamperedPath, Buffer.from("PK\x03\x04changed-after-queueing"));
    await runWorker(tamperedWork);
    workRow = await client.query(
      "SELECT status, outcome FROM outbox_outboxwork WHERE id = $1",
      [tamperedWork],
    );
    expect(workRow.rows[0]).toMatchObject({
      status: "skipped",
      outcome: { state: "skipped", reason: "release_archive_unavailable" },
    });

    const unpaidRetrieval = await makeOrder("retrieve-unpaid", {
      stateValue: "ready_for_final_payment",
      finalStatus: "unpaid",
    });
    await makeFile(unpaidRetrieval.orderId, "reject-retrieve-unpaid-doc", bytes);
    const unpaidRetrievalResponse = await update(senderId, {
      kind: "callback",
      text: `file:${unpaidRetrieval.reference}:reject-retrieve-unpaid-doc`,
    });
    expect(unpaidRetrievalResponse.status).toBe(409);
    expect(unpaidRetrievalResponse.body).toMatchObject({
      reason: "delivery_unavailable",
      action: "open_order_detail",
      message: expect.any(String),
    });

    const nonDeliveryRetrieval = await update(senderId, {
      kind: "callback",
      text: `file:${nonDelivery.reference}:reject-source-doc`,
    });
    expect(nonDeliveryRetrieval.status).toBe(409);
    expect(nonDeliveryRetrieval.body).toMatchObject({
      reason: "delivery_unavailable",
      action: "open_order_detail",
    });

    const swapped = await update(senderId, {
      kind: "callback",
      text: `file:${wrongOrder.reference}:reject-other-order-doc`,
    });
    expect(swapped.status).toBe(404);

    const foreignAccess = await update(foreignId, {
      kind: "callback",
      text: `file:${wrongOwner.reference}:reject-wrong-owner-doc`,
    });
    expect(foreignAccess.status).toBe(404);

    const tamperedRetrieval = await update(senderId, {
      kind: "callback",
      text: `file:${tampered.reference}:reject-tampered-doc`,
    });
    expect(tamperedRetrieval.status).toBe(409);
    expect(tamperedRetrieval.body).toMatchObject({
      reason: "document_unavailable",
      action: "open_order_detail",
    });

    const telegram = await control("GET");
    expect(telegram.documents).toEqual([]);
    expect(telegram.documentUploads).toEqual([]);
    const evidence = await client.query(
      `SELECT count(*)::int AS count FROM orders_deliverysend
       WHERE recipient_telegram_id = ANY($1)`,
      [[Number(senderId), Number(foreignId)]],
    );
    expect(evidence.rows[0].count).toBe(0);
  } finally {
    await client.end();
  }
}, 120_000);
