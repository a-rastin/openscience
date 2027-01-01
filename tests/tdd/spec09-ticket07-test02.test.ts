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

test("Authorized deletion atomically records deletion, blocks access, cancels queued work and audits redacted while unrelated documents stay accessible", async () => {
  const state = readHarnessState();
  const senderId = "990702";
  const reference = "delete-records-order-990702";
  const fixedNow = "2027-02-03T09:00:00Z";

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

  let updateId = 990702000;
  const update = async (body: Record<string, unknown>) => {
    const currentUpdateId = updateId++;
    const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${state.botApiToken}`,
        "Content-Type": "application/json",
        "X-Telegram-Sender-Id": senderId,
        "X-Telegram-Update-Id": String(currentUpdateId),
        "Idempotency-Key": `delete-${currentUpdateId}`,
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
       VALUES ($1, $2, 'Secret retention order title', 'Researcher 990702',
               'paper', 'delivered', TRUE, 2)
       RETURNING id::int AS id`,
      [customerId, reference],
    );
    const orderId = order.rows[0].id as number;
    mkdirSync(state.privateDocumentRoot, { recursive: true });
    const targetBytes = Buffer.from("PK\x03\x04delete-target-990702");
    const unrelatedBytes = Buffer.from("PK\x03\x04unrelated-retained-990702");
    const targetPath = join(state.privateDocumentRoot, "delete-target-990702");
    const unrelatedPath = join(
      state.privateDocumentRoot,
      "unrelated-retained-990702",
    );
    writeFileSync(targetPath, targetBytes);
    writeFileSync(unrelatedPath, unrelatedBytes);
    const targetChecksum = createHash("sha256")
      .update(targetBytes)
      .digest("hex");
    const target = await client.query(
      `INSERT INTO orders_filereference
         (order_id, reference, purpose, available, storage_path, checksum,
          size, version)
       VALUES ($1, 'delete-target-990702', 'archive', TRUE, $2, $3, $4, 2)
       RETURNING id::int AS id`,
      [orderId, targetPath, targetChecksum, targetBytes.length],
    );
    const targetId = target.rows[0].id as number;
    const unrelated = await client.query(
      `INSERT INTO orders_filereference
         (order_id, reference, purpose, available, storage_path, checksum,
          size, version)
       VALUES ($1, 'unrelated-retained-990702', 'archive', TRUE, $2, $3, $4, 2)
       RETURNING id::int AS id`,
      [
        orderId,
        unrelatedPath,
        createHash("sha256").update(unrelatedBytes).digest("hex"),
        unrelatedBytes.length,
      ],
    );
    const targetPayload = JSON.stringify({
      order_reference: reference,
      document_reference: "delete-target-990702",
      version: 2,
    });
    const unrelatedPayload = JSON.stringify({
      order_reference: reference,
      document_reference: "unrelated-retained-990702",
      version: 2,
    });
    const targetMirror = await client.query(
      `INSERT INTO outbox_outboxwork
         (work_type, status, effect_key, target_version, payload, attempt_count,
          verification_attempt_count, next_retry_at, failure_reason, created_at)
       VALUES ('document_mirror', 'pending', 'document_mirror:delete-target-990702',
               2, $1::jsonb, 0, 0, $2, '', $2)
       RETURNING id::int AS id`,
      [targetPayload, fixedNow],
    );
    const targetRelease = await client.query(
      `INSERT INTO outbox_outboxwork
         (work_type, status, effect_key, target_version, payload, attempt_count,
          verification_attempt_count, next_retry_at, failure_reason, created_at)
       VALUES ('file_release', 'pending', 'release:delete-records-order-990702:v2',
               2, $1::jsonb, 0, 0, $2, '', $2)
       RETURNING id::int AS id`,
      [targetPayload, fixedNow],
    );
    const unrelatedWork = await client.query(
      `INSERT INTO outbox_outboxwork
         (work_type, status, effect_key, target_version, payload, attempt_count,
          verification_attempt_count, next_retry_at, failure_reason, created_at)
       VALUES ('document_mirror', 'pending', 'document_mirror:unrelated-retained-990702',
               2, $1::jsonb, 0, 0, $2, '', $2)
       RETURNING id::int AS id`,
      [unrelatedPayload, fixedNow],
    );

    const session = await createManagerSession("delete-manager-990702");
    const retentionPath = "/admin/orders/retentionreview/";
    const page = await fetchAdminPage(state, retentionPath, session);
    expect(page.status).toBe(200);
    const downloadPath = `/admin/orders/retentionreview/${targetId}/download/`;
    const beforeDownload = await fetch(`${state.baseUrl}${downloadPath}`, {
      headers: { Cookie: `sessionid=${session}` },
      redirect: "manual",
    });
    expect(beforeDownload.status).toBe(200);

    const deletePath = `/admin/orders/retentionreview/${targetId}/delete/`;
    const rejected = await fetch(`${state.baseUrl}${deletePath}`, {
      method: "POST",
      redirect: "manual",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        correlation_key: "delete-anonymous-990702",
        reason: "Retention cleanup",
      }),
    });
    expect([302, 403]).toContain(rejected.status);
    const stillThere = await client.query(
      "SELECT count(*)::int AS count FROM orders_documentdeletion",
    );
    expect(stillThere.rows[0].count).toBe(0);

    const deleted = await postAdminForm(state, deletePath, session, page, {
      correlation_key: "delete-target-990702",
      reason: "Retention cleanup",
    });
    expect(deleted.status).toBe(302);
    const deletions = await client.query(
      `SELECT id::int AS id, file_reference_id::int AS file_reference_id,
              reason
       FROM orders_documentdeletion`,
    );
    expect(deletions.rows).toEqual([
      {
        id: expect.any(Number),
        file_reference_id: targetId,
        reason: "Retention cleanup",
      },
    ]);
    const files = await client.query(
      `SELECT id::int AS id, available FROM orders_filereference
       WHERE order_id = $1 ORDER BY id`,
      [orderId],
    );
    expect(files.rows).toEqual([
      { id: targetId, available: false },
      { id: unrelated.rows[0].id, available: true },
    ]);
    const targetWork = await client.query(
      `SELECT id::int AS id, status, completed_at, outcome,
              lease_expires_at, claim_token
       FROM outbox_outboxwork WHERE id = ANY($1::int[]) ORDER BY id`,
      [[targetMirror.rows[0].id, targetRelease.rows[0].id]],
    );
    for (const row of targetWork.rows) {
      expect(row.status).toBe("skipped");
      expect(row.outcome).toEqual({
        state: "skipped",
        reason: "document_deleted",
      });
      expect(row.completed_at).not.toBeNull();
      expect(row.lease_expires_at).toBeNull();
      expect(row.claim_token).toBeNull();
    }
    const unrelatedRow = await client.query(
      "SELECT status, completed_at FROM outbox_outboxwork WHERE id = $1",
      [unrelatedWork.rows[0].id],
    );
    expect(unrelatedRow.rows[0]).toEqual({
      status: "pending",
      completed_at: null,
    });

    const audit = await client.query(
      `SELECT operation, target_type, target_id, before, after
       FROM audit_manageraction WHERE correlation_key = $1`,
      ["delete-target-990702"],
    );
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0]).toMatchObject({
      operation: "delete_retained_document",
      target_type: "file_reference",
      target_id: String(targetId),
    });
    const serialized = JSON.stringify({
      before: audit.rows[0].before,
      after: audit.rows[0].after,
    });
    expect(serialized).not.toContain(targetPath);
    expect(serialized).not.toContain(targetChecksum);
    expect(serialized).not.toContain("Secret retention order title");

    const afterDownload = await fetch(`${state.baseUrl}${downloadPath}`, {
      headers: { Cookie: `sessionid=${session}` },
      redirect: "manual",
    });
    expect([403, 404]).toContain(afterDownload.status);
    const unrelatedDownload = await fetch(
      `${state.baseUrl}/admin/orders/retentionreview/${unrelated.rows[0].id}/download/`,
      {
        headers: { Cookie: `sessionid=${session}` },
        redirect: "manual",
      },
    );
    expect(unrelatedDownload.status).toBe(200);

    const repeated = await postAdminForm(state, deletePath, session, page, {
      correlation_key: "delete-target-990702",
      reason: "Retention cleanup",
    });
    expect(repeated.status).toBe(302);
    const repeatedFreshKey = await postAdminForm(
      state,
      deletePath,
      session,
      page,
      {
        correlation_key: "delete-target-again-990702",
        reason: "Retention cleanup again",
      },
    );
    expect([302, 409]).toContain(repeatedFreshKey.status);
    const deletionCount = await client.query(
      "SELECT count(*)::int AS count FROM orders_documentdeletion",
    );
    expect(deletionCount.rows[0].count).toBe(1);
    const auditCount = await client.query(
      "SELECT count(*)::int AS count FROM audit_manageraction WHERE operation = 'delete_retained_document'",
    );
    expect(auditCount.rows[0].count).toBe(1);
    const targetAfter = await client.query(
      "SELECT available FROM orders_filereference WHERE id = $1",
      [targetId],
    );
    expect(targetAfter.rows[0].available).toBe(false);
  } finally {
    await client.end();
  }
}, 90_000);
