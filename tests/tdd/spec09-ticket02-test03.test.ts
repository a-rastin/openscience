import pg from "pg";
import { expect, test } from "vitest";
import { runOutbox } from "../harness/outbox";
import { readHarnessState } from "../harness/state";

test("Completed mirrors do not repeat and a second document gets a distinct copy without counting as delivery", async () => {
  const state = readHarnessState();
  const senderId = "990203";
  const reference = "mirror-distinct-order-990203";
  const firstPdf = Buffer.from("%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\nONE\n%%EOF\n");
  const secondPdf = Buffer.from("%PDF-1.4\n2 0 obj\n<< /Type /Catalog >>\nendobj\nTWO\n%%EOF\n");

  const control = await fetch(`${state.telegramApiBaseUrl}/__control`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      memberships: { [senderId]: { status: "member" } },
      files: {
        "mirror-distinct-one": firstPdf.toString("base64"),
        "mirror-distinct-two": secondPdf.toString("base64"),
      },
    }),
  });
  expect(control.ok).toBe(true);

  const start = await fetch(`${state.baseUrl}/private/v1/updates/`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${state.botApiToken}`,
      "Content-Type": "application/json",
      "X-Telegram-Sender-Id": senderId,
      "Idempotency-Key": "spec09-mirror-distinct-start",
    },
    body: JSON.stringify({
      display_name: "مشتری ۹۹۰۲۰۳",
      chat_type: "private",
      kind: "message",
      text: "/start",
    }),
  });
  expect(start.status).toBe(200);

  const client = new pg.Client({ ...state.database, database: state.database.name });
  await client.connect();
  try {
    const customer = await client.query(
      "SELECT id::int AS id FROM access_customer WHERE telegram_id = $1",
      [senderId],
    );
    const order = await client.query(
      `INSERT INTO orders_order
       (customer_id, reference, title, researcher_name, state, offering, version, accepted_at)
       VALUES ($1, $2, 'Mirror order', '', 'paid_awaiting_delivery', 'paper', 1, NOW())
       RETURNING id::int AS id`,
      [customer.rows[0].id, reference],
    );
    const orderId = order.rows[0].id as number;

    const first = await runOutbox([
      "register-document",
      "--order-reference",
      reference,
      "--file-id",
      "mirror-distinct-one",
      "--file-size",
      String(firstPdf.length),
      "--purpose",
      "source",
      "--retry-key",
      "distinct-one",
      "--version",
      "1",
    ]);
    expect(first.code, first.stderr).toBe(0);
    const firstOutput = JSON.parse(first.stdout);
    const second = await runOutbox([
      "register-document",
      "--order-reference",
      reference,
      "--file-id",
      "mirror-distinct-two",
      "--file-size",
      String(secondPdf.length),
      "--purpose",
      "comments",
      "--retry-key",
      "distinct-two",
      "--version",
      "2",
    ]);
    expect(second.code, second.stderr).toBe(0);
    const secondOutput = JSON.parse(second.stdout);
    expect(secondOutput.reference).not.toBe(firstOutput.reference);
    expect(secondOutput.work_id).not.toBe(firstOutput.work_id);
    expect(secondOutput.mirror_id).not.toBe(firstOutput.mirror_id);

    const works = await client.query(
      `SELECT id::int AS id, effect_key, target_version, payload
       FROM outbox_outboxwork
       WHERE work_type = 'document_mirror'
         AND payload->>'order_reference' = $1
       ORDER BY id`,
      [reference],
    );
    expect(works.rows).toHaveLength(2);
    expect(new Set(works.rows.map((row) => row.effect_key)).size).toBe(2);
    expect(works.rows.map((row) => row.target_version)).toEqual([1, 2]);

    const worker1 = await runOutbox([
      "worker",
      "--work-id",
      String(firstOutput.work_id),
    ]);
    expect(worker1.code, worker1.stderr).toBe(0);
    const firstState = await (
      await fetch(`${state.telegramApiBaseUrl}/__control`)
    ).json();
    expect(firstState.documentUploads).toHaveLength(1);
    expect(
      Buffer.from(firstState.documentUploads[0].contentBase64, "base64"),
    ).toEqual(firstPdf);
    const firstWork = await client.query(
      "SELECT completed_at, outcome FROM outbox_outboxwork WHERE id = $1",
      [firstOutput.work_id],
    );

    const replay = await runOutbox([
      "worker",
      "--work-id",
      String(firstOutput.work_id),
    ]);
    expect(replay.code, replay.stderr).toBe(0);
    const afterReplay = await (
      await fetch(`${state.telegramApiBaseUrl}/__control`)
    ).json();
    expect(afterReplay.documentUploads).toHaveLength(1);
    const firstWorkAfterReplay = await client.query(
      "SELECT completed_at, outcome FROM outbox_outboxwork WHERE id = $1",
      [firstOutput.work_id],
    );
    expect(firstWorkAfterReplay.rows).toEqual(firstWork.rows);

    const worker2 = await runOutbox([
      "worker",
      "--work-id",
      String(secondOutput.work_id),
    ]);
    expect(worker2.code, worker2.stderr).toBe(0);
    const finalState = await (
      await fetch(`${state.telegramApiBaseUrl}/__control`)
    ).json();
    expect(finalState.documentUploads).toHaveLength(2);
    expect(
      Buffer.from(finalState.documentUploads[1].contentBase64, "base64"),
    ).toEqual(secondPdf);
    expect(finalState.messages).toEqual([]);
    expect(finalState.documents).toEqual([]);

    const mirrors = await client.query(
      `SELECT m.message_id, m.channel_id, f.version, f.reference, f.id::int AS file_id
       FROM orders_documentmirror m
       JOIN orders_filereference f ON f.id = m.file_reference_id
       JOIN outbox_outboxwork w ON w.id = m.work_id
       WHERE w.id IN ($1, $2)
       ORDER BY w.id`,
      [firstOutput.work_id, secondOutput.work_id],
    );
    expect(mirrors.rows).toHaveLength(2);
    expect(mirrors.rows[0].version).toBe(1);
    expect(mirrors.rows[0].reference).toBe(firstOutput.reference);
    expect(mirrors.rows[1].version).toBe(2);
    expect(mirrors.rows[1].reference).toBe(secondOutput.reference);
    expect(mirrors.rows[0].message_id).not.toBe(mirrors.rows[1].message_id);
    for (const mirror of mirrors.rows) {
      expect(mirror.channel_id).toBe(state.staffChannelId);
      expect(mirror.message_id).toBeGreaterThan(0);
    }
    const mirrorByWork = await client.query(
      `SELECT work_id::int AS work_id, message_id
       FROM orders_documentmirror WHERE work_id IN ($1, $2) ORDER BY work_id`,
      [firstOutput.work_id, secondOutput.work_id],
    );
    expect(mirrorByWork.rows[0].message_id).toBe(
      Number(firstWork.rows[0].outcome.message_id),
    );
    void mirrorByWork;

    const orderAfter = await client.query(
      `SELECT state, version, revision_confirmed_at, revision_due_at,
              (SELECT count(*)::int FROM revisions_revision r WHERE r.order_id = o.id) AS revisions
       FROM orders_order o WHERE o.id = $1`,
      [orderId],
    );
    expect(orderAfter.rows).toEqual([
      {
        state: "paid_awaiting_delivery",
        version: 1,
        revision_confirmed_at: null,
        revision_due_at: null,
        revisions: 0,
      },
    ]);
  } finally {
    await client.query(
      `DELETE FROM outbox_outboxwork WHERE payload->>'order_reference' = $1`,
      [reference],
    );
    await client.query("DELETE FROM orders_order WHERE reference = $1", [reference]);
    await client.end();
  }
}, 60_000);
