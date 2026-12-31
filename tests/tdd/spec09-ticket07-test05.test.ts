import { createHash } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import pg from "pg";
import { expect, test } from "vitest";
import {
  createManagerSession,
  fetchAdminPage,
  postAdminForm,
} from "../harness/admin";
import { runOutbox } from "../harness/outbox";
import { readHarnessState } from "../harness/state";

test("Restored pre-deletion snapshot bytes and stale jobs stay blocked after reapplying deletion records while an unrelated retained archive is retrievable", async () => {
  const state = readHarnessState();
  const senderId = "990705";
  const reference = "restore-delete-order-990705";
  const fixedNow = "2027-02-06T09:00:00Z";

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

  let updateId = 990705000;
  const update = async (body: Record<string, unknown>) => {
    const currentUpdateId = updateId++;
    const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${state.botApiToken}`,
        "Content-Type": "application/json",
        "X-Telegram-Sender-Id": senderId,
        "X-Telegram-Update-Id": String(currentUpdateId),
        "Idempotency-Key": `restore-${currentUpdateId}`,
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
       VALUES ($1, $2, 'Restore deletion order', 'Researcher 990705',
               'paper', 'delivered', TRUE, 2)
       RETURNING id::int AS id`,
      [customerId, reference],
    );
    const orderId = order.rows[0].id as number;
    mkdirSync(state.privateDocumentRoot, { recursive: true });
    const deletedBytes = Buffer.from("PK\x03\x04restored-deleted-990705");
    const retainedBytes = Buffer.from("PK\x03\x04unrelated-retained-990705");
    const deletedPath = join(state.privateDocumentRoot, "restore-deleted-990705");
    const retainedPath = join(state.privateDocumentRoot, "restore-retained-990705");
    writeFileSync(deletedPath, deletedBytes);
    writeFileSync(retainedPath, retainedBytes);
    const deletedFile = await client.query(
      `INSERT INTO orders_filereference
         (order_id, reference, purpose, available, storage_path, checksum,
          size, version)
       VALUES ($1, 'restore-deleted-990705', 'archive', TRUE, $2, $3, $4, 2)
       RETURNING id::int AS id`,
      [
        orderId,
        deletedPath,
        createHash("sha256").update(deletedBytes).digest("hex"),
        deletedBytes.length,
      ],
    );
    const deletedFileId = deletedFile.rows[0].id as number;
    const retainedFile = await client.query(
      `INSERT INTO orders_filereference
         (order_id, reference, purpose, available, storage_path, checksum,
          size, version)
       VALUES ($1, 'restore-retained-990705', 'archive', TRUE, $2, $3, $4, 2)
       RETURNING id::int AS id`,
      [
        orderId,
        retainedPath,
        createHash("sha256").update(retainedBytes).digest("hex"),
        retainedBytes.length,
      ],
    );
    const retainedFileId = retainedFile.rows[0].id as number;
    const deletedPayload = JSON.stringify({
      order_reference: reference,
      document_reference: "restore-deleted-990705",
      telegram_id: Number(senderId),
      version: 2,
    });
    const mirrorWork = await client.query(
      `INSERT INTO outbox_outboxwork
         (work_type, status, effect_key, target_version, payload, attempt_count,
          verification_attempt_count, next_retry_at, failure_reason, created_at)
       VALUES ('document_mirror', 'pending', 'document_mirror:restore-deleted-990705',
               2, $1::jsonb, 0, 0, $2, '', $2)
       RETURNING id::int AS id`,
      [deletedPayload, fixedNow],
    );
    const mirrorWorkId = mirrorWork.rows[0].id as number;
    const releaseWork = await client.query(
      `INSERT INTO outbox_outboxwork
         (work_type, status, effect_key, target_version, payload, attempt_count,
          verification_attempt_count, next_retry_at, failure_reason, created_at)
       VALUES ('file_release', 'pending', $1,
               2, $2::jsonb, 0, 0, $3, '', $3)
       RETURNING id::int AS id`,
      [`release:${reference}:v2`, deletedPayload, fixedNow],
    );
    const releaseWorkId = releaseWork.rows[0].id as number;
    await client.query(
      `INSERT INTO orders_documentmirror
         (file_reference_id, work_id, channel_id, message_id, sent_at, created_at)
       VALUES ($1, $2, $3, 701, $4, $4)`,
      [deletedFileId, mirrorWorkId, state.staffChannelId, fixedNow],
    );
    await client.query(
      `INSERT INTO orders_deliverysend
         (order_id, file_reference_id, version, recipient_telegram_id,
          message_id, sent_at, created_at)
       VALUES ($1, $2, 2, $3, 301, $4, $4)`,
      [orderId, retainedFileId, Number(senderId), fixedNow],
    );

    const session = await createManagerSession("restore-manager-990705");
    const retentionPath = "/admin/orders/retentionreview/";
    const page = await fetchAdminPage(state, retentionPath, session);
    const deleted = await postAdminForm(
      state,
      `/admin/orders/retentionreview/${deletedFileId}/delete/`,
      session,
      page,
      { correlation_key: "delete-before-restore-990705", reason: "Retention" },
    );
    expect(deleted.status).toBe(302);

    const exported = await runOutbox(["export-deletions"]);
    expect(exported.code, exported.stderr).toBe(0);
    const records = JSON.parse(exported.stdout);
    expect(records.records).toHaveLength(1);
    const recordsFile = join(dirname(state.clockFile), "deletions-990705.json");
    writeFileSync(recordsFile, JSON.stringify(records.records));

    writeFileSync(deletedPath, deletedBytes);
    await client.query(
      "UPDATE orders_filereference SET available = TRUE WHERE id = $1",
      [deletedFileId],
    );
    await client.query("DELETE FROM orders_documentdeletion");
    await client.query(
      `UPDATE outbox_outboxwork
       SET status = 'pending', completed_at = NULL, outcome = NULL,
           failure_reason = '', lease_expires_at = NULL, claim_token = NULL
       WHERE id = ANY($1::int[])`,
      [[mirrorWorkId, releaseWorkId]],
    );
    const before = await runOutbox([
      "recovery-issues",
      "--records-file",
      recordsFile,
    ]);
    expect(before.code, before.stderr).toBe(0);
    expect(JSON.parse(before.stdout).issues.length).toBeGreaterThan(0);

    const reapplied = await runOutbox([
      "reapply-deletions",
      "--records-file",
      recordsFile,
    ]);
    expect(reapplied.code, reapplied.stderr).toBe(0);
    const reappliedSummary = JSON.parse(reapplied.stdout);
    expect(reappliedSummary.applied).toBe(1);
    expect(reappliedSummary.issues).toEqual([]);

    const secondReapply = await runOutbox([
      "reapply-deletions",
      "--records-file",
      recordsFile,
    ]);
    expect(secondReapply.code, secondReapply.stderr).toBe(0);
    expect(JSON.parse(secondReapply.stdout).issues).toEqual([]);

    expect(existsSync(deletedPath)).toBe(false);
    expect(existsSync(retainedPath)).toBe(true);
    const deletion = await client.query(
      `SELECT count(*)::int AS count FROM orders_documentdeletion
       WHERE file_reference_id = $1`,
      [deletedFileId],
    );
    expect(deletion.rows[0].count).toBe(1);
    const files = await client.query(
      `SELECT id::int AS id, available FROM orders_filereference
       WHERE order_id = $1 ORDER BY id`,
      [orderId],
    );
    expect(files.rows).toEqual([
      { id: deletedFileId, available: false },
      { id: retainedFileId, available: true },
    ]);
    const works = await client.query(
      `SELECT status, outcome FROM outbox_outboxwork
       WHERE id = ANY($1::int[]) ORDER BY id`,
      [[mirrorWorkId, releaseWorkId]],
    );
    for (const row of works.rows) {
      expect(row.status).toBe("skipped");
      expect(row.outcome).toEqual({
        state: "skipped",
        reason: "document_deleted",
      });
    }
    const tasks = await client.query(
      `SELECT target_type, status, message_id
       FROM orders_deletioncleanuptask
       WHERE deletion_id = (SELECT id FROM orders_documentdeletion WHERE file_reference_id = $1)
       ORDER BY target_type`,
      [deletedFileId],
    );
    expect(tasks.rows).toEqual([
      { target_type: "channel_copy", status: "pending", message_id: 701 },
      { target_type: "private_bytes", status: "completed", message_id: null },
    ]);
    const issuesAfter = await runOutbox([
      "recovery-issues",
      "--records-file",
      recordsFile,
    ]);
    expect(issuesAfter.code, issuesAfter.stderr).toBe(0);
    expect(JSON.parse(issuesAfter.stdout).issues).toEqual([]);

    for (const workId of [mirrorWorkId, releaseWorkId]) {
      const worker = await runOutbox(["worker", "--work-id", String(workId)]);
      expect(worker.code, worker.stderr).toBe(0);
    }
    expect((await control("GET")).documentUploads).toHaveLength(0);
    const deletedRetrieval = await update({
      kind: "callback",
      text: `file:${reference}:restore-deleted-990705`,
    });
    expect(deletedRetrieval.status).toBe(409);
    expect((await control("GET")).documentUploads).toHaveLength(0);

    const retainedRetrieval = await update({
      kind: "callback",
      text: `file:${reference}:restore-retained-990705`,
    });
    expect(retainedRetrieval.status).toBe(200);
    const telegram = await control("GET");
    expect(telegram.documentUploads).toHaveLength(1);
    expect(telegram.documentUploads[0].chatId).toBe(senderId);
    expect(Buffer.from(telegram.documentUploads[0].contentBase64, "base64")).toEqual(
      retainedBytes,
    );
  } finally {
    await client.end();
  }
}, 90_000);
