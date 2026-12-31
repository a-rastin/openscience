import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import { expect, test } from "vitest";
import { runOutbox } from "../harness/outbox";
import { readHarnessState } from "../harness/state";

test("A lost Valkey job waits for lease expiry then a new job resumes the same file release without a new business request", async () => {
  const state = readHarnessState();
  const customerId = "830601";
  const reference = "opaque-order-830601";
  const effectKey = `release:830601:v4`;
  const fixedNow = "2026-12-31T10:00:00Z";

  const control = await fetch(`${state.telegramApiBaseUrl}/__control`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({}),
  });
  expect(control.status).toBe(200);
  const setClock = (now: string) =>
    fetch(`${state.telegramApiBaseUrl}/__control/clock`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ now }),
    });
  expect((await setClock(fixedNow)).status).toBe(200);

  const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${state.botApiToken}`,
      "Content-Type": "application/json",
      "X-Telegram-Sender-Id": customerId,
      "Idempotency-Key": "start-830601",
    },
    body: JSON.stringify({
      display_name: `مشتری ${customerId}`,
      chat_type: "private",
      kind: "message",
      text: "/start",
    }),
  });
  expect(response.status).toBe(200);

  const client = new pg.Client({
    host: state.database.host,
    port: state.database.port,
    database: state.database.name,
    user: state.database.user,
    password: state.database.password,
  });
  await client.connect();
  try {
    const customer = await client.query(
      "SELECT id::int AS id FROM access_customer WHERE telegram_id = $1",
      [customerId],
    );
    const insertedOrder = await client.query(
      "INSERT INTO orders_order (customer_id, reference, title, researcher_name, state, offering, version) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id::int AS id",
      [
        customer.rows[0].id,
        reference,
        "عنوان اولیه 830601",
        "",
        "paid_awaiting_delivery",
        "thesis_proposal",
        4,
      ],
    );
    const releaseBytes = Buffer.from("PK\x03\x04release-830601");
    mkdirSync(state.privateDocumentRoot, { recursive: true });
    const releasePath = join(state.privateDocumentRoot, "PRIVATE-DOC-830601");
    writeFileSync(releasePath, releaseBytes);
    await client.query(
      `INSERT INTO orders_filereference
         (order_id, reference, purpose, available, storage_path, checksum, size, version)
       VALUES ($1, $2, 'archive', TRUE, $3, $4, $5, 4)`,
      [
        insertedOrder.rows[0].id,
        "PRIVATE-DOC-830601",
        releasePath,
        createHash("sha256").update(releaseBytes).digest("hex"),
        releaseBytes.length,
      ],
    );
    await client.query(
      "UPDATE outbox_outboxwork SET completed_at = NOW() WHERE completed_at IS NULL AND effect_key NOT LIKE '%830601%'",
    );

    const example = await runOutbox([
      "example",
      "--work-type",
      "file_release",
      "--effect-key",
      effectKey,
      "--target-version",
      "4",
      "--order-reference",
      reference,
      "--new-title",
      "عنوان آماده تحویل 830601",
      "--payload",
      JSON.stringify({
        order_reference: reference,
        telegram_id: Number(customerId),
        document_reference: "PRIVATE-DOC-830601",
      }),
    ]);
    expect(example.code, example.stderr).toBe(0);
    const workId = JSON.parse(example.stdout).work_id as number;

    const queueUrl = `${state.telegramApiBaseUrl}/__valkey/enqueue`;
    const dispatch = () =>
      runOutbox(["dispatch", "--queue-url", queueUrl, "--lease-seconds", "60"]);

    const first = await dispatch();
    expect(first.code, first.stderr).toBe(0);
    let queue = await (
      await fetch(`${state.telegramApiBaseUrl}/__control`)
    ).json();
    expect(queue.queue).toEqual([{ work_id: workId }]);

    await fetch(`${state.telegramApiBaseUrl}/__control/queue`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ clear: true }),
    });
    queue = await (await fetch(`${state.telegramApiBaseUrl}/__control`)).json();
    expect(queue.queue).toEqual([]);

    expect((await setClock("2026-12-31T10:00:30Z")).status).toBe(200);
    const beforeExpiry = await dispatch();
    expect(beforeExpiry.code, beforeExpiry.stderr).toBe(0);
    queue = await (await fetch(`${state.telegramApiBaseUrl}/__control`)).json();
    expect(queue.queue).toEqual([]);
    const leased = await client.query(
      "SELECT lease_expires_at, completed_at FROM outbox_outboxwork WHERE id = $1",
      [workId],
    );
    expect(leased.rows[0].completed_at).toBeNull();
    expect(new Date(leased.rows[0].lease_expires_at).toISOString()).toBe(
      "2026-12-31T10:01:00.000Z",
    );

    expect((await setClock("2026-12-31T10:01:01Z")).status).toBe(200);
    const afterExpiry = await dispatch();
    expect(afterExpiry.code, afterExpiry.stderr).toBe(0);
    queue = await (await fetch(`${state.telegramApiBaseUrl}/__control`)).json();
    expect(queue.queue).toEqual([{ work_id: workId }]);

    const worker = await runOutbox(["worker", "--work-id", String(workId)]);
    expect(worker.code, worker.stderr).toBe(0);

    const afterWork = await (
      await fetch(`${state.telegramApiBaseUrl}/__control`)
    ).json();
    expect(afterWork.documents).toEqual([]);
    expect(afterWork.documentUploads).toHaveLength(1);
    expect(afterWork.documentUploads[0]).toMatchObject({ chatId: customerId });
    expect(
      Buffer.from(afterWork.documentUploads[0].contentBase64, "base64"),
    ).toEqual(releaseBytes);

    const order = await client.query(
      "SELECT title, version FROM orders_order WHERE reference = $1",
      [reference],
    );
    expect(order.rows).toEqual([
      { title: "عنوان آماده تحویل 830601", version: 4 },
    ]);
    const work = await client.query(
      `SELECT attempt_count, completed_at, lease_expires_at
       FROM outbox_outboxwork WHERE id = $1`,
      [workId],
    );
    expect(work.rows[0].attempt_count).toBe(1);
    expect(new Date(work.rows[0].completed_at).toISOString()).toBe(
      "2026-12-31T10:01:01.000Z",
    );
    expect(work.rows[0].lease_expires_at).toBeNull();
    const workCount = await client.query(
      "SELECT count(*)::int AS count FROM outbox_outboxwork WHERE effect_key = $1",
      [effectKey],
    );
    expect(workCount.rows[0].count).toBe(1);
  } finally {
    await client.query(
      "DELETE FROM orders_filereference WHERE reference = $1",
      ["PRIVATE-DOC-830601"],
    );
    await client.query(
      "DELETE FROM outbox_outboxwork WHERE effect_key LIKE '%830601%'",
    );
    await client.end();
    await fetch(`${state.telegramApiBaseUrl}/__control/clock`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ now: null }),
    });
  }
}, 30_000);
