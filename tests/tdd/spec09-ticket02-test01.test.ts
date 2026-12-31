import pg from "pg";
import { expect, test } from "vitest";
import { runOutbox } from "../harness/outbox";
import { readHarnessState } from "../harness/state";

test("A Customer upload queues one pending mirror and rollback schedules no copy", async () => {
  const state = readHarnessState();
  const senderId = "990201";
  const displayName = "مشتری ۹۹۰۲۰۱";
  const pdf = Buffer.from("%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n");
  const otherPdf = Buffer.from(
    "%PDF-1.4\n2 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n",
  );

  const control = await fetch(`${state.telegramApiBaseUrl}/__control`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      memberships: { [senderId]: { status: "member" } },
      files: {
        "mirror-doc": pdf.toString("base64"),
        "mirror-rollback-doc": otherPdf.toString("base64"),
      },
    }),
  });
  expect(control.ok).toBe(true);

  let updateId = 990201001;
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
    "spec09-mirror-start",
  );
  expect(started.status).toBe(200);
  const reference = started.body.draft.reference as string;
  const chosen = await sendUpdate(
    { kind: "callback", text: `intake:answer:${reference}:source_type:1:thesis` },
    "spec09-mirror-source-type",
  );
  expect(chosen.status).toBe(200);

  const client = new pg.Client({ ...state.database, database: state.database.name });
  await client.connect();
  try {
    const accepted = await sendUpdate(
      {
        kind: "message",
        text: "",
        telegram_document: {
          file_id: "mirror-doc",
          file_size: pdf.length,
          file_name: "thesis.pdf",
        },
      },
      "spec09-mirror-upload",
    );
    expect(accepted.status).toBe(200);
    expect(accepted.body).toMatchObject({
      view: "intake",
      draft: {
        reference,
        step: "instructions",
        version: 3,
        answers: { source_type: "thesis" },
      },
    });
    const fileReference = accepted.body.draft.answers.source as string;
    expect(typeof fileReference).toBe("string");

    const order = await client.query(
      `SELECT o.id::int AS order_id, o.version, o.state
       FROM orders_order o JOIN orders_intakedraft d ON d.order_id = o.id
       WHERE d.reference = $1`,
      [reference],
    );
    const orderId = order.rows[0].order_id as number;
    const file = await client.query(
      `SELECT id::int AS id, version, available
       FROM orders_filereference WHERE order_id = $1 AND reference = $2`,
      [orderId, fileReference],
    );
    expect(file.rows).toHaveLength(1);

    const works = await client.query(
      `SELECT id::int AS id, effect_key, work_type, status, target_version,
              attempt_count, completed_at, payload
       FROM outbox_outboxwork
       WHERE work_type = 'document_mirror'
         AND payload->>'document_reference' = $1`,
      [fileReference],
    );
    expect(works.rows).toHaveLength(1);
    expect(works.rows[0]).toMatchObject({
      work_type: "document_mirror",
      status: "pending",
      target_version: file.rows[0].version,
      attempt_count: 0,
      completed_at: null,
    });
    expect(works.rows[0].payload).toMatchObject({
      order_reference: reference,
      document_reference: fileReference,
      version: file.rows[0].version,
    });

    const mirrors = await client.query(
      `SELECT id::int AS id, channel_id, message_id
       FROM orders_documentmirror
       WHERE file_reference_id = $1 AND work_id = $2`,
      [file.rows[0].id, works.rows[0].id],
    );
    expect(mirrors.rows).toEqual([
      { id: expect.any(Number), channel_id: "", message_id: null },
    ]);

    const controlState = await (await fetch(`${state.telegramApiBaseUrl}/__control`)).json();
    expect(controlState.documents).toEqual([]);
    expect(controlState.documentUploads).toEqual([]);

    const rollbackOrder = await client.query(
      `INSERT INTO orders_order
       (customer_id, reference, title, researcher_name, state, offering, version)
       VALUES ((SELECT customer_id FROM orders_order WHERE id = $1),
               $2, '', '', 'intake', 'paper', 1)
       RETURNING id::int AS id`,
      [orderId, "mirror-rollback-order-990201"],
    );
    const rollbackOrderId = rollbackOrder.rows[0].id as number;
    const rolledBack = await runOutbox([
      "register-document",
      "--order-reference",
      "mirror-rollback-order-990201",
      "--file-id",
      "mirror-rollback-doc",
      "--file-size",
      String(otherPdf.length),
      "--purpose",
      "source",
      "--retry-key",
      "spec09-mirror-rollback",
      "--version",
      "1",
      "--rollback",
    ]);
    expect(rolledBack.code).not.toBe(0);
    const leftover = await client.query(
      `SELECT
         (SELECT count(*)::int FROM orders_filereference WHERE order_id = $1) AS files,
         (SELECT count(*)::int FROM orders_documentmirror m
          JOIN orders_filereference f ON f.id = m.file_reference_id
          WHERE f.order_id = $1) AS mirrors,
         (SELECT count(*)::int FROM outbox_outboxwork w
          WHERE w.payload->>'order_reference' = $2) AS works`,
      [rollbackOrderId, "mirror-rollback-order-990201"],
    );
    expect(leftover.rows).toEqual([{ files: 0, mirrors: 0, works: 0 }]);

    await client.query(
      `DELETE FROM outbox_outboxwork
       WHERE payload->>'order_reference' IN ($1, $2)`,
      [reference, "mirror-rollback-order-990201"],
    );
    await client.query(
      "DELETE FROM orders_order WHERE id IN ($1, $2)",
      [orderId, rollbackOrderId],
    );
  } finally {
    await client.end();
  }
}, 60_000);
