import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import { expect, test } from "vitest";
import { runOutbox } from "../harness/outbox";
import { readHarnessState } from "../harness/state";

test("Confirmed revised delivery closes only the matching Revision, records Telegram evidence, replays once and shows the delivered version in Order history", async () => {
  const state = readHarnessState();
  const sender = "105004";
  const reference = "revision-complete-105004";
  const client = new pg.Client({
    ...state.database,
    database: state.database.name,
  });
  await client.connect();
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
  let updateId = 105004000;
  try {
    const customerId = (
      await client.query(
        "INSERT INTO access_customer (telegram_id, display_name) VALUES ($1, $2) RETURNING id::int AS id",
        [Number(sender), `مشتری ${sender}`],
      )
    ).rows[0].id as number;
    mkdirSync(state.privateDocumentRoot, { recursive: true });
    const writeArchive = (
      referenceName: string,
      content: Buffer,
      version: number,
    ) => {
      const path = join(state.privateDocumentRoot, referenceName);
      writeFileSync(path, content);
      return {
        path,
        checksum: createHash("sha256").update(content).digest("hex"),
        size: content.length,
        version,
      };
    };
    const originalContent = Buffer.from("PK\x03\x04original-complete");
    const earlierContent = Buffer.from("PK\x03\x04earlier-complete");
    const revisedContent = Buffer.from("PK\x03\x04revised-complete");
    const original = writeArchive(`${reference}-original`, originalContent, 2);
    const earlier = writeArchive(`${reference}-earlier`, earlierContent, 3);
    const revised = writeArchive(`${reference}-revised`, revisedContent, 4);

    const orderId = (
      await client.query(
        `INSERT INTO orders_order
           (customer_id, reference, title, researcher_name, offering, state,
            intake_completed, version)
         VALUES ($1, $2, 'پایان‌نامه', 'پژوهشگر', 'paper', 'delivered', TRUE, 4)
         RETURNING id::int AS id`,
        [customerId, reference],
      )
    ).rows[0].id as number;
    const quoteId = (
      await client.query(
        `INSERT INTO quotes_quote (order_id, option, total, duration)
         VALUES ($1, 'standard', 400, 4) RETURNING id::int AS id`,
        [orderId],
      )
    ).rows[0].id as number;
    await client.query(
      `INSERT INTO payments_paymentobligation (quote_id, kind, amount, status)
       VALUES ($1, 'deposit', 200, 'paid'), ($1, 'final_payment', 200, 'paid')`,
      [quoteId],
    );
    const originalId = (
      await client.query(
        `INSERT INTO orders_filereference
           (order_id, reference, purpose, available, storage_path, checksum, size, version)
         VALUES ($1, $2, 'archive', TRUE, $3, $4, $5, 2) RETURNING id::int AS id`,
        [orderId, `${reference}-original`, original.path, original.checksum, original.size],
      )
    ).rows[0].id as number;
    const originalSendId = (
      await client.query(
        `INSERT INTO orders_deliverysend
           (order_id, file_reference_id, version, recipient_telegram_id, message_id, sent_at)
         VALUES ($1, $2, 2, $3, 801, '2026-09-20T08:30:00Z') RETURNING id::int AS id`,
        [orderId, originalId, Number(sender)],
      )
    ).rows[0].id as number;
    const earlierRevisionId = (
      await client.query(
        `INSERT INTO revisions_revision
           (order_id, reference, fee, status, eligibility, version, submitted_at,
            confirmed_at, due_at, request_text)
         VALUES ($1, $2, 0, 'delivered', 'free', 1, '2026-10-02T12:00:00Z',
                 '2027-01-01T10:00:00Z', '2027-01-05T10:00:00Z', 'پیشین')
         RETURNING id::int AS id`,
        [orderId, `rev-earlier-${sender}`],
      )
    ).rows[0].id as number;
    const earlierId = (
      await client.query(
        `INSERT INTO orders_filereference
           (order_id, reference, purpose, available, storage_path, checksum, size, version, revision_id)
         VALUES ($1, $2, 'archive', TRUE, $3, $4, $5, 3, $6) RETURNING id::int AS id`,
        [
          orderId,
          `${reference}-earlier`,
          earlier.path,
          earlier.checksum,
          earlier.size,
          earlierRevisionId,
        ],
      )
    ).rows[0].id as number;
    const earlierSendId = (
      await client.query(
        `INSERT INTO orders_deliverysend
           (order_id, file_reference_id, version, recipient_telegram_id, message_id, sent_at)
         VALUES ($1, $2, 3, $3, 802, '2026-10-01T09:00:00Z') RETURNING id::int AS id`,
        [orderId, earlierId, Number(sender)],
      )
    ).rows[0].id as number;
    const currentRevisionId = (
      await client.query(
        `INSERT INTO revisions_revision
           (order_id, reference, fee, status, eligibility, version, submitted_at,
            confirmed_at, due_at, request_text)
         VALUES ($1, $2, 350, 'confirmed', 'paid', 1, '2026-10-02T12:00:00Z',
                 '2027-01-01T10:00:00Z', '2027-01-05T10:00:00Z', 'اصلاحیه')
         RETURNING id::int AS id`,
        [orderId, `rev-current-${sender}`],
      )
    ).rows[0].id as number;
    const revisedId = (
      await client.query(
        `INSERT INTO orders_filereference
           (order_id, reference, purpose, available, storage_path, checksum, size, version, revision_id)
         VALUES ($1, $2, 'archive', TRUE, $3, $4, $5, 4, $6) RETURNING id::int AS id`,
        [
          orderId,
          `${reference}-revised`,
          revised.path,
          revised.checksum,
          revised.size,
          currentRevisionId,
        ],
      )
    ).rows[0].id as number;
    const payload = JSON.stringify({
      order_reference: reference,
      telegram_id: Number(sender),
      document_reference: `${reference}-revised`,
    });
    const releaseId = (
      await client.query(
        `INSERT INTO outbox_outboxwork
           (work_type, status, effect_key, target_version, payload, attempt_count,
            verification_attempt_count, next_retry_at, failure_reason, created_at)
         VALUES ('file_release', 'pending', $1, 4, $2::jsonb, 0, 0,
                 '2027-01-03T09:00:00Z', '', '2027-01-03T09:00:00Z')
         RETURNING id::int AS id`,
        [`release:${reference}:v4`, payload],
      )
    ).rows[0].id as number;

    await control("PUT", {
      memberships: { [sender]: { status: "member" } },
      mode: "success",
      messageDate: "2027-01-03T10:00:00Z",
    });
    const update = async (body: Record<string, unknown>) => {
      const currentUpdateId = updateId++;
      const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${state.botApiToken}`,
          "Content-Type": "application/json",
          "X-Telegram-Sender-Id": sender,
          "X-Telegram-Update-Id": String(currentUpdateId),
          "Idempotency-Key": `complete-${currentUpdateId}`,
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

    const originalRedelivery = await update({
      kind: "callback",
      text: `file:${originalId}`,
    });
    expect(originalRedelivery.status).toBe(200);
    const earlierRedelivery = await update({
      kind: "callback",
      text: `file:${earlierId}`,
    });
    expect(earlierRedelivery.status).toBe(200);
    let current = await client.query(
      "SELECT status FROM revisions_revision WHERE id = $1",
      [currentRevisionId],
    );
    expect(current.rows[0].status).toBe("confirmed");
    let revisedSends = await client.query(
      "SELECT count(*)::int AS count FROM orders_deliverysend WHERE file_reference_id = $1",
      [revisedId],
    );
    expect(revisedSends.rows[0].count).toBe(0);

    const worker = await runOutbox(["worker", "--work-id", String(releaseId)]);
    expect(worker.code, worker.stderr).toBe(0);
    current = await client.query(
      "SELECT status FROM revisions_revision WHERE id = $1",
      [currentRevisionId],
    );
    expect(current.rows[0].status).toBe("delivered");
    const evidence = await client.query(
      `SELECT version, recipient_telegram_id, message_id, sent_at
       FROM orders_deliverysend WHERE file_reference_id = $1`,
      [revisedId],
    );
    expect(evidence.rows).toHaveLength(1);
    expect(evidence.rows[0]).toMatchObject({
      version: 4,
      recipient_telegram_id: Number(sender),
    });
    expect(Number(evidence.rows[0].message_id)).toBeGreaterThan(0);
    expect(new Date(evidence.rows[0].sent_at).toISOString()).toBe(
      "2027-01-03T10:00:00.000Z",
    );
    const firstSend = await client.query(
      "SELECT message_id, sent_at FROM orders_deliverysend WHERE id = $1",
      [originalSendId],
    );
    expect(firstSend.rows[0]).toEqual({
      message_id: "801",
      sent_at: new Date("2026-09-20T08:30:00Z"),
    });
    const earlierSend = await client.query(
      "SELECT message_id, sent_at FROM orders_deliverysend WHERE id = $1",
      [earlierSendId],
    );
    expect(earlierSend.rows[0]).toEqual({
      message_id: "802",
      sent_at: new Date("2026-10-01T09:00:00Z"),
    });

    const replay = await runOutbox(["worker", "--work-id", String(releaseId)]);
    expect(replay.code, replay.stderr).toBe(0);
    revisedSends = await client.query(
      "SELECT count(*)::int AS count FROM orders_deliverysend WHERE file_reference_id = $1",
      [revisedId],
    );
    expect(revisedSends.rows[0].count).toBe(1);
    current = await client.query(
      "SELECT status FROM revisions_revision WHERE id = $1",
      [currentRevisionId],
    );
    expect(current.rows[0].status).toBe("delivered");

    const history = await update({
      kind: "callback",
      text: "view:order_history",
    });
    expect(history.status).toBe(200);
    expect(history.body.message).toContain("نسخه تحویل‌شده: 4");
  } finally {
    await client.end();
  }
}, 90_000);
