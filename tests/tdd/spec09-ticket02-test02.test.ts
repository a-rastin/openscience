import { existsSync, readFileSync } from "node:fs";
import pg from "pg";
import { expect, test } from "vitest";
import { runOutbox } from "../harness/outbox";
import { readHarnessState } from "../harness/state";

test("The worker mirrors exact validated bytes to the staff channel with a redacted caption", async () => {
  const state = readHarnessState();
  const senderId = "990202";
  const displayName = "مشتری محرمانه ۹۹۰۲۰۲";
  const title = "SECRET-RESEARCH-TITLE-990202";
  const researcher = "SECRET-RESEARCHER-990202";
  const pdf = Buffer.from(
    "%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\nSECRET-CONTENT-990202\n%%EOF\n",
  );

  const control = await fetch(`${state.telegramApiBaseUrl}/__control`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      memberships: { [senderId]: { status: "member" } },
      files: { "mirror-send-doc": pdf.toString("base64") },
    }),
  });
  expect(control.ok).toBe(true);

  let updateId = 990202001;
  const sendUpdate = async (body: Record<string, unknown>, retryKey: string) => {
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
        display_name: displayName,
        chat_type: "private",
        ...body,
      }),
    });
    return { status: response.status, body: await response.json() };
  };

  const started = await sendUpdate(
    { kind: "callback", text: "intake:start:paper" },
    "spec09-mirror-send-start",
  );
  expect(started.status).toBe(200);
  const reference = started.body.draft.reference as string;
  const chosen = await sendUpdate(
    { kind: "callback", text: `intake:answer:${reference}:source_type:1:thesis` },
    "spec09-mirror-send-source-type",
  );
  expect(chosen.status).toBe(200);
  const accepted = await sendUpdate(
    {
      kind: "message",
      text: "",
      telegram_document: {
        file_id: "mirror-send-doc",
        file_size: pdf.length,
        file_name: "SECRET-FILENAME-990202.pdf",
      },
    },
    "spec09-mirror-send-upload",
  );
  expect(accepted.status).toBe(200);
  const fileReference = accepted.body.draft.answers.source as string;

  const client = new pg.Client({ ...state.database, database: state.database.name });
  await client.connect();
  try {
    const order = await client.query(
      `SELECT o.id::int AS order_id
       FROM orders_order o JOIN orders_intakedraft d ON d.order_id = o.id
       WHERE d.reference = $1`,
      [reference],
    );
    const orderId = order.rows[0].order_id as number;
    await client.query(
      `UPDATE orders_order
       SET state = 'accepted', version = 2, title = $2, researcher_name = $3
       WHERE id = $1`,
      [orderId, title, researcher],
    );

    const work = await client.query(
      `SELECT id::int AS id
       FROM outbox_outboxwork
       WHERE work_type = 'document_mirror'
         AND payload->>'document_reference' = $1`,
      [fileReference],
    );
    expect(work.rows).toHaveLength(1);
    const workId = work.rows[0].id as number;

    const worker = await runOutbox(["worker", "--work-id", String(workId)]);
    expect(worker.code, worker.stderr).toBe(0);

    const telegram = await (
      await fetch(`${state.telegramApiBaseUrl}/__control`)
    ).json();
    expect(telegram.documentUploads).toHaveLength(1);
    const upload = telegram.documentUploads[0];
    expect(upload.chatId).toBe(state.staffChannelId);
    expect(Buffer.from(upload.contentBase64, "base64")).toEqual(pdf);
    const caption = String(upload.caption);
    for (const forbidden of [
      senderId,
      displayName,
      reference,
      title,
      researcher,
      "SECRET-CONTENT-990202",
      "SECRET-FILENAME-990202",
      state.privateDocumentRoot,
      "@",
    ]) {
      expect(caption).not.toContain(forbidden);
    }
    expect(caption.length).toBeLessThan(200);

    const stored = await client.query(
      `SELECT m.channel_id, m.message_id, m.sent_at,
              f.version, f.id::int AS file_id,
              w.status, w.attempt_count, w.completed_at, w.outcome
       FROM orders_documentmirror m
       JOIN orders_filereference f ON f.id = m.file_reference_id
       JOIN outbox_outboxwork w ON w.id = m.work_id
       WHERE w.id = $1`,
      [workId],
    );
    expect(stored.rows).toHaveLength(1);
    const mirror = stored.rows[0];
    expect(mirror.channel_id).toBe(state.staffChannelId);
    expect(typeof mirror.message_id).toBe("number");
    expect(mirror.message_id).toBeGreaterThan(0);
    expect(mirror.sent_at).not.toBeNull();
    expect(mirror.version).toBe(1);
    expect(mirror.status).toBe("completed");
    expect(mirror.attempt_count).toBe(1);
    expect(mirror.completed_at).not.toBeNull();
    expect(JSON.stringify(mirror.outcome)).not.toContain(
      state.privateDocumentRoot,
    );
    expect(JSON.stringify(mirror.outcome)).not.toContain("SECRET-CONTENT-990202");
    expect(JSON.stringify(mirror.outcome)).not.toContain(fileReference);

    const log = existsSync(state.logFile)
      ? readFileSync(state.logFile, "utf8")
      : "";
    expect(log).not.toContain(state.privateDocumentRoot);
    expect(log).not.toContain(title);
  } finally {
    await client.query(
      `DELETE FROM outbox_outboxwork WHERE payload->>'order_reference' = $1`,
      [reference],
    );
    await client.query("DELETE FROM orders_order WHERE reference = $1", [reference]);
    await client.end();
  }
}, 60_000);
