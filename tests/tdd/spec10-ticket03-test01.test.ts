import { createHash } from "node:crypto";
import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";
import { docx as makeDocx } from "./spec09-ticket03-fixtures";

test("A Customer replaces Revision text with a Word document then text and retains every version", async () => {
  const state = readHarnessState();
  const sender = "103001";
  const orderReference = "revision-amend-history-103001";
  const firstSendAt = "2026-09-22T08:30:00Z";
  const submitAt = "2026-10-01T12:00:00Z";
  const documentAt = "2026-10-23T12:00:00Z";
  const finalAt = "2026-10-24T12:00:00Z";
  const docx = makeDocx();

  const control = async (path: string, body: unknown) => {
    const response = await fetch(`${state.telegramApiBaseUrl}${path}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    expect(response.ok).toBe(true);
  };
  await control("/__control", {
    memberships: { [sender]: { status: "member" } },
    files: { "revision-word": docx.toString("base64") },
  });

  let updateId = 103001001;
  const sendUpdate = async (
    body: Record<string, unknown>,
    retryKey: string,
  ) => {
    const current = updateId++;
    const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${state.botApiToken}`,
        "Content-Type": "application/json",
        "X-Telegram-Sender-Id": sender,
        "X-Telegram-Update-Id": String(current),
        "Idempotency-Key": retryKey,
      },
      body: JSON.stringify({
        update_id: current,
        display_name: `مشتری ${sender}`,
        chat_type: "private",
        ...body,
      }),
    });
    return { status: response.status, body: await response.json() };
  };

  const client = new pg.Client({
    ...state.database,
    database: state.database.name,
  });
  await client.connect();
  try {
    await control("/__control/clock", { now: submitAt });
    expect(
      (await sendUpdate({ kind: "message", text: "/start" }, "spec10-03-start"))
        .status,
    ).toBe(200);
    const customer = await client.query(
      "SELECT id::int AS id FROM access_customer WHERE telegram_id = $1",
      [sender],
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
      [orderId, `archive-${orderReference}`],
    );
    await client.query(
      `INSERT INTO orders_deliverysend
         (order_id, file_reference_id, version, recipient_telegram_id,
          message_id, sent_at)
       VALUES ($1, $2, 2, $3, 701, $4)`,
      [orderId, archive.rows[0].id, Number(sender), firstSendAt],
    );

    const submitted = await sendUpdate(
      {
        kind: "callback",
        text: `revision:submit:${orderReference}`,
        revision_text: "نسخه اول",
      },
      "spec10-03-submit",
    );
    expect(submitted.status).toBe(200);
    expect(submitted.body).toMatchObject({
      version: 1,
      eligibility: "free",
      fee: 0,
    });
    const reference = submitted.body.reference as string;

    await control("/__control/clock", { now: documentAt });
    const document = await sendUpdate(
      {
        kind: "callback",
        text: `revision:amend:${orderReference}:1`,
        text: "",
        telegram_document: {
          file_id: "revision-word",
          file_size: docx.length,
          file_name: "revision.docx",
        },
      },
      "spec10-03-document",
    );
    expect(document.status, JSON.stringify(document.body)).toBe(200);
    expect(document.body).toMatchObject({
      reference,
      version: 2,
      eligibility: "free",
      fee: 0,
      submitted_at: submitAt,
      amended_at: documentAt,
    });

    await control("/__control/clock", { now: finalAt });
    const final = await sendUpdate(
      {
        kind: "callback",
        text: `revision:amend:${orderReference}:2`,
        revision_text: "نسخه سوم نهایی",
      },
      "spec10-03-final",
    );
    expect(final.status, JSON.stringify(final.body)).toBe(200);
    expect(final.body).toMatchObject({
      reference,
      version: 3,
      eligibility: "free",
      fee: 0,
      status: "awaiting_confirmation",
      submitted_at: submitAt,
      amended_at: finalAt,
    });

    const revision = await client.query(
      `SELECT version, submitted_at, eligibility, fee, status,
              request_text, document_reference
       FROM revisions_revision WHERE reference = $1`,
      [reference],
    );
    expect(revision.rows).toEqual([
      {
        version: 3,
        submitted_at: new Date(submitAt),
        eligibility: "free",
        fee: 0,
        status: "awaiting_confirmation",
        request_text: "نسخه سوم نهایی",
        document_reference: "",
      },
    ]);
    const versions = await client.query(
      `SELECT version, submitted_at, request_text, document_reference
       FROM revisions_revisionversion
       WHERE revision_id = (SELECT id FROM revisions_revision WHERE reference = $1)
       ORDER BY version`,
      [reference],
    );
    expect(versions.rows).toEqual([
      {
        version: 1,
        submitted_at: new Date(submitAt),
        request_text: "نسخه اول",
        document_reference: "",
      },
      {
        version: 2,
        submitted_at: new Date(documentAt),
        request_text: "",
        document_reference: expect.any(String),
      },
      {
        version: 3,
        submitted_at: new Date(finalAt),
        request_text: "نسخه سوم نهایی",
        document_reference: "",
      },
    ]);
    const storedDocument = await client.query(
      `SELECT f.order_id::int AS order_id, f.revision_id::int AS revision_id,
              f.purpose, f.version, f.size, f.checksum
       FROM orders_filereference f
       WHERE f.reference = $1`,
      [versions.rows[1].document_reference],
    );
    expect(storedDocument.rows).toEqual([
      {
        order_id: orderId,
        revision_id: expect.any(Number),
        purpose: "revision",
        version: 2,
        size: docx.length,
        checksum: createHash("sha256").update(docx).digest("hex"),
      },
    ]);

    const history = await sendUpdate(
      { kind: "callback", text: "view:order_history" },
      "spec10-03-history",
    );
    expect(history.status).toBe(200);
    expect(history.body.message).toContain("نسخه سوم نهایی");
  } finally {
    await client.end();
  }
}, 60_000);
