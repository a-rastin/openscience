import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import { expect, test } from "vitest";
import {
  createManagerSession,
  fetchAdminPage,
  postAdminForm,
} from "../harness/admin";
import { readHarnessState } from "../harness/state";

test("Repeated retention reviews keep retained versions accessible past the free Revision month and show channel copy status", async () => {
  const state = readHarnessState();
  const senderId = "990701";
  const reference = "retention-review-990701";
  const fixedNow = "2027-02-01T09:00:00Z";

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

  let updateId = 990701000;
  const update = async (body: Record<string, unknown>) => {
    const currentUpdateId = updateId++;
    const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${state.botApiToken}`,
        "Content-Type": "application/json",
        "X-Telegram-Sender-Id": senderId,
        "X-Telegram-Update-Id": String(currentUpdateId),
        "Idempotency-Key": `retention-${currentUpdateId}`,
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
  expect((await setClock(fixedNow)).status).toBe(200);
  expect((await update({ kind: "message", text: "/start" })).status).toBe(200);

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
       VALUES ($1, $2, 'Retention review order', 'Researcher 990701',
               'paper', 'delivered', TRUE, 3)
       RETURNING id::int AS id`,
      [customerId, reference],
    );
    const orderId = order.rows[0].id as number;
    mkdirSync(state.privateDocumentRoot, { recursive: true });
    const original = Buffer.from("PK\x03\x04retained-original-990701");
    const revised = Buffer.from("PK\x03\x04retained-revised-990701");
    const originalPath = join(state.privateDocumentRoot, "retained-orig-990701");
    const revisedPath = join(state.privateDocumentRoot, "retained-rev-990701");
    writeFileSync(originalPath, original);
    writeFileSync(revisedPath, revised);
    const originalFile = await client.query(
      `INSERT INTO orders_filereference
         (order_id, reference, purpose, available, storage_path, checksum,
          size, version)
       VALUES ($1, 'retained-orig-990701', 'archive', TRUE, $2, $3, $4, 2)
       RETURNING id::int AS id`,
      [
        orderId,
        originalPath,
        createHash("sha256").update(original).digest("hex"),
        original.length,
      ],
    );
    await client.query(
      `INSERT INTO orders_filereference
         (order_id, reference, purpose, available, storage_path, checksum,
          size, version)
       VALUES ($1, 'retained-rev-990701', 'archive', TRUE, $2, $3, $4, 3)`,
      [
        orderId,
        revisedPath,
        createHash("sha256").update(revised).digest("hex"),
        revised.length,
      ],
    );
    const mirrorWork = await client.query(
      `INSERT INTO outbox_outboxwork
         (work_type, status, effect_key, target_version, payload, attempt_count,
          verification_attempt_count, next_retry_at, failure_reason, created_at)
       VALUES ('document_mirror', 'completed', 'document_mirror:retained-orig-990701',
               2, $1::jsonb, 1, 0, $2, '', $2)
       RETURNING id::int AS id`,
      [
        JSON.stringify({
          order_reference: reference,
          document_reference: "retained-orig-990701",
          version: 2,
          purpose: "archive",
        }),
        fixedNow,
      ],
    );
    await client.query(
      `INSERT INTO orders_documentmirror
         (file_reference_id, work_id, channel_id, message_id, sent_at, created_at)
       VALUES ($1, $2, $3, 501, $4, $4)`,
      [
        originalFile.rows[0].id,
        mirrorWork.rows[0].id,
        state.staffChannelId,
        fixedNow,
      ],
    );

    const session = await createManagerSession("retention-manager-990701");
    const retentionPath = "/admin/orders/retentionreview/";
    const page = await fetchAdminPage(state, retentionPath, session);
    expect(page.status).toBe(200);
    expect(page.html).toContain(reference);
    expect(page.html).toContain("2");
    expect(page.html).toContain("3");
    expect(page.html.toLowerCase()).toContain("mirrored");
    expect(page.html.toLowerCase()).toContain("not copied");

    for (const now of [
      "2027-02-01T09:00:00Z",
      "2027-03-10T09:00:00Z",
      "2027-04-20T09:00:00Z",
    ]) {
      expect((await setClock(now)).status).toBe(200);
      const current = await fetchAdminPage(state, retentionPath, session);
      expect(current.status).toBe(200);
      const reviewed = await postAdminForm(
        state,
        "/admin/orders/retentionreview/run-review/",
        session,
        current,
        {},
      );
      expect(reviewed.status).toBe(302);
    }
    const reviews = await client.query(
      "SELECT count(*)::int AS count FROM orders_retentionreview",
    );
    expect(reviews.rows[0].count).toBeGreaterThanOrEqual(2);
    const files = await client.query(
      `SELECT reference, available FROM orders_filereference
       WHERE order_id = $1 ORDER BY version`,
      [orderId],
    );
    expect(files.rows).toEqual([
      { reference: "retained-orig-990701", available: true },
      { reference: "retained-rev-990701", available: true },
    ]);
    const after = await fetchAdminPage(state, retentionPath, session);
    expect(after.status).toBe(200);
    expect(after.html).toContain(reference);
    expect(after.html.toLowerCase()).toContain("mirrored");
  } finally {
    await client.end();
  }
}, 90_000);
