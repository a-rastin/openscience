import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";
import { docx } from "./spec09-ticket03-fixtures";

test("Revision accepts a validated Word document and rejects empty disguised oversized and foreign-Order submissions without side effects", async () => {
  const state = readHarnessState();
  const senderId = "101002";
  const orderReference = "revision-doc-order-101002";
  const firstSendAt = "2026-09-22T08:30:00Z";
  const laterSubmitAt = "2026-10-01T13:00:00Z";
  const word = docx();
  const script = Buffer.from("#!/bin/sh\necho unsafe\n");

  const control = await fetch(`${state.telegramApiBaseUrl}/__control`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      memberships: { [senderId]: { status: "member" } },
      files: {
        "revision-word": word.toString("base64"),
        "revision-disguised": script.toString("base64"),
      },
    }),
  });
  expect(control.ok).toBe(true);

  let updateId = 101002001;
  const setClock = async (now: string) => {
    const response = await fetch(
      `${state.telegramApiBaseUrl}/__control/clock`,
      {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ now }),
      },
    );
    expect(response.ok).toBe(true);
  };
  const sendUpdate = async (
    body: Record<string, unknown>,
    retryKey: string,
  ) => {
    const currentUpdateId = updateId++;
    const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${state.botApiToken}`,
        "Content-Type": "application/json",
        "X-Telegram-Sender-Id": senderId,
        "X-Telegram-Update-Id": String(currentUpdateId),
        "Idempotency-Key": retryKey,
      },
      body: JSON.stringify({
        update_id: currentUpdateId,
        display_name: `مشتری ${senderId}`,
        chat_type: "private",
        ...body,
      }),
    });
    expect(response.headers.get("X-Telegram-Update-Status")).toBe("completed");
    return { status: response.status, body: await response.json() };
  };

  await setClock("2026-10-01T12:00:00Z");
  expect(
    (await sendUpdate({ kind: "message", text: "/start" }, "spec10-02-start"))
      .status,
  ).toBe(200);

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
       VALUES ($1, $2, 'پایان‌نامه', 'پژوهشگر', 'paper', 'delivered', TRUE, 2)
       RETURNING id::int AS id`,
      [customerId, orderReference],
    );
    const orderId = order.rows[0].id as number;
    const archive = await client.query(
      `INSERT INTO orders_filereference
         (order_id, reference, purpose, available, version)
       VALUES ($1, $2, 'archive', TRUE, 2)
       RETURNING id::int AS id`,
      [orderId, "revision-doc-archive-101002"],
    );
    await client.query(
      `INSERT INTO orders_deliverysend
         (order_id, file_reference_id, version, recipient_telegram_id,
          message_id, sent_at)
       VALUES ($1, $2, 2, $3, 502, $4)`,
      [orderId, archive.rows[0].id, Number(senderId), firstSendAt],
    );
    const otherOrder = await client.query(
      `INSERT INTO orders_order
         (customer_id, reference, title, researcher_name, offering, state,
          intake_completed, version)
       VALUES ($1, $2, 'سفارش دیگر', 'پژوهشگر', 'paper', 'delivered', TRUE, 1)
       RETURNING id::int AS id`,
      [customerId, "revision-doc-foreign-101002"],
    );
    await client.query(
      `INSERT INTO orders_filereference
         (order_id, reference, purpose, available, version)
       VALUES ($1, $2, 'revision', TRUE, 1)`,
      [otherOrder.rows[0].id, "foreign-revision-reference-101002"],
    );

    const prompt = await sendUpdate(
      { kind: "callback", text: `revision:start:${orderReference}` },
      "spec10-02-prompt",
    );
    expect(prompt.status).toBe(200);

    const rejected = [
      [
        { kind: "message", text: "   " },
        "spec10-02-empty",
        400,
        "invalid_revision_content",
      ],
      [
        {
          kind: "message",
          text: "",
          telegram_document: {
            file_id: "revision-disguised",
            file_size: script.length,
            file_name: "revision.docx",
          },
        },
        "spec10-02-disguised",
        400,
        "invalid_document",
      ],
      [
        {
          kind: "message",
          text: "",
          telegram_document: {
            file_id: "revision-word",
            file_size: 20_000_001,
            file_name: "revision.docx",
          },
        },
        "spec10-02-oversized",
        400,
        "document_too_large",
      ],
      [
        {
          kind: "message",
          text: "",
          file_reference: "foreign-revision-reference-101002",
        },
        "spec10-02-foreign",
        400,
        "invalid_document",
      ],
    ] as const;
    for (const [body, retryKey, status, reason] of rejected) {
      const response = await sendUpdate(body, retryKey);
      expect(response.status, JSON.stringify(response.body)).toBe(status);
      expect(response.body).toMatchObject({ reason });
      expect(JSON.stringify(response.body)).not.toMatch(
        /foreign-revision-reference-101002/,
      );
    }

    const beforeValid = await client.query(
      `SELECT
         (SELECT count(*)::int FROM revisions_revision WHERE order_id = $1) AS revisions,
         (SELECT count(*)::int FROM orders_filereference WHERE order_id = $1) AS files`,
      [orderId],
    );
    expect(beforeValid.rows).toEqual([{ revisions: 0, files: 1 }]);

    await setClock(laterSubmitAt);
    const accepted = await sendUpdate(
      {
        kind: "message",
        text: "",
        telegram_document: {
          file_id: "revision-word",
          file_size: word.length,
          file_name: "revision.docx",
        },
      },
      "spec10-02-valid",
    );
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
    expect(accepted.body).toMatchObject({
      version: 1,
      submitted_at: laterSubmitAt,
      eligibility: "free",
      fee: 0,
      next_action: "await_confirmation",
    });

    const revision = await client.query(
      `SELECT id::int AS id, reference, status, eligibility, fee, version,
              submitted_at, request_text, document_reference
       FROM revisions_revision WHERE order_id = $1`,
      [orderId],
    );
    expect(revision.rows).toHaveLength(1);
    expect(revision.rows[0]).toMatchObject({
      reference: accepted.body.reference,
      status: "awaiting_confirmation",
      eligibility: "free",
      fee: 0,
      version: 1,
      submitted_at: new Date(laterSubmitAt),
      request_text: "",
    });
    const documentReference = revision.rows[0].document_reference as string;
    expect(typeof documentReference).toBe("string");
    expect(documentReference.length).toBeGreaterThan(8);

    const stored = await client.query(
      `SELECT reference, order_id::int AS order_id, revision_id::int AS revision_id,
              purpose, available, storage_path, size, checksum, version
       FROM orders_filereference WHERE reference = $1`,
      [documentReference],
    );
    expect(stored.rows).toHaveLength(1);
    expect(stored.rows[0]).toMatchObject({
      reference: documentReference,
      order_id: orderId,
      revision_id: revision.rows[0].id,
      purpose: "revision",
      available: true,
      size: word.length,
      checksum: createHash("sha256").update(word).digest("hex"),
      version: 1,
    });
    const storagePath = stored.rows[0].storage_path as string;
    expect(existsSync(storagePath)).toBe(true);
    expect(readFileSync(storagePath)).toEqual(word);
    expect(JSON.stringify(accepted.body)).not.toContain(storagePath);
    const mirrorWork = await client.query(
      `SELECT count(*)::int AS count FROM outbox_outboxwork
       WHERE work_type = 'document_mirror'
         AND payload->>'document_reference' = $1`,
      [documentReference],
    );
    expect(mirrorWork.rows[0].count).toBe(1);
  } finally {
    await client.end();
  }
}, 60_000);
