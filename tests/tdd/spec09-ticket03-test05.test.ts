import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import { expect, test } from "vitest";
import {
  createManagerSession,
  fetchAdminPage,
  postAdminMultipart,
} from "../harness/admin";
import { runOutbox } from "../harness/outbox";
import { readHarnessState } from "../harness/state";
import {
  buildZip,
  cleanupOrder,
  docx,
  html,
  pdf,
  validArchive,
} from "./spec09-ticket03-fixtures";

test("The original ZIP is verified in private storage with one mirror and a redacted audit while a revised archive keeps its own version and Revision link", async () => {
  const state = readHarnessState();
  const client = new pg.Client({ ...state.database, database: state.database.name });
  await client.connect();
  const control = await fetch(`${state.telegramApiBaseUrl}/__control`, {
    method: "GET",
  });
  expect(control.ok).toBe(true);
  try {
    const customer = await client.query(
      `INSERT INTO access_customer (telegram_id, display_name, created_at, wallet_version)
       VALUES (990305, 'Secret archive customer 990305', NOW(), 0) RETURNING id::int AS id`,
    );
    const order = await client.query(
      `INSERT INTO orders_order
       (customer_id, reference, title, researcher_name, state, offering, version, intake_completed)
       VALUES ($1, 'archive-store-990305', 'Secret archive title 990305',
               'Secret researcher 990305', 'accepted', 'thesis_proposal', 1, TRUE)
       RETURNING id::int AS id`,
      [customer.rows[0].id],
    );
    const orderId = order.rows[0].id as number;
    const reference = "archive-store-990305";
    const session = await createManagerSession("archive-store-manager-990305");
    const path = `/admin/orders/order/${orderId}/archive/`;
    const page = await fetchAdminPage(state, path, session);
    expect(page.status).toBe(200);

    const original = validArchive("thesis_proposal");
    const originalChecksum = createHash("sha256").update(original).digest("hex");
    const uploaded = await postAdminMultipart(
      state,
      path,
      session,
      page,
      { expected_version: "1", correlation_key: "store-key-990305" },
      { field: "archive", name: "delivery.zip", content: original },
    );
    expect(uploaded.status, uploaded.html.slice(0, 300)).toBe(302);

    const first = await client.query(
      `SELECT f.id::int AS id, f.reference, f.purpose, f.available, f.size,
              f.checksum, f.version, f.revision_id, f.storage_path,
              o.version AS order_version
       FROM orders_filereference f JOIN orders_order o ON o.id = f.order_id
       WHERE f.order_id = $1 AND f.purpose = 'archive'`,
      [orderId],
    );
    expect(first.rows).toHaveLength(1);
    const originalFile = first.rows[0];
    expect(originalFile).toMatchObject({
      purpose: "archive",
      available: true,
      size: original.length,
      checksum: originalChecksum,
      version: 2,
      revision_id: null,
      order_version: 2,
    });
    expect(typeof originalFile.storage_path).toBe("string");
    expect(originalFile.storage_path.startsWith(state.privateDocumentRoot)).toBe(true);
    expect(existsSync(originalFile.storage_path)).toBe(true);
    expect(readFileSync(originalFile.storage_path)).toEqual(original);
    const log = existsSync(state.logFile) ? readFileSync(state.logFile, "utf8") : "";
    expect(log).not.toContain(originalFile.storage_path);

    const works = await client.query(
      `SELECT w.id::int AS id, w.work_type, w.status, w.effect_key,
              w.target_version, w.attempt_count, w.completed_at, w.payload
       FROM outbox_outboxwork w
       WHERE w.work_type = 'document_mirror'
         AND w.payload->>'document_reference' = $1`,
      [originalFile.reference],
    );
    expect(works.rows).toHaveLength(1);
    const originalWork = works.rows[0];
    expect(originalWork).toMatchObject({
      work_type: "document_mirror",
      status: "pending",
      target_version: 2,
      attempt_count: 0,
      completed_at: null,
    });
    expect(originalWork.payload).toEqual({
      order_reference: reference,
      document_reference: originalFile.reference,
      version: 2,
      purpose: "archive",
    });
    const mirrors = await client.query(
      `SELECT id::int AS id, channel_id, message_id
       FROM orders_documentmirror WHERE file_reference_id = $1`,
      [originalFile.id],
    );
    expect(mirrors.rows).toEqual([
      { id: expect.any(Number), channel_id: "", message_id: null },
    ]);

    const audit = await client.query(
      `SELECT u.username, a.target_type, a.target_id, a.operation,
              a.correlation_key, a.before, a.after
       FROM audit_manageraction a JOIN auth_user u ON u.id = a.manager_id
       WHERE a.correlation_key = $1`,
      ["store-key-990305"],
    );
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0]).toMatchObject({
      username: "archive-store-manager-990305",
      target_type: "order",
      target_id: String(orderId),
      operation: "register_delivery_archive",
      correlation_key: "store-key-990305",
    });
    expect(audit.rows[0].before).toMatchObject({ version: 1 });
    expect(audit.rows[0].after).toMatchObject({
      version: 2,
      revision_id: null,
      checksum: originalChecksum,
      size: original.length,
    });
    const serializedAudit = JSON.stringify(audit.rows[0]);
    expect(serializedAudit).not.toContain(originalFile.storage_path);
    expect(serializedAudit).not.toContain("Secret archive title");
    expect(serializedAudit).not.toContain("Secret archive customer");

    const worker = await runOutbox([
      "worker",
      "--work-id",
      String(originalWork.id),
    ]);
    expect(worker.code, worker.stderr).toBe(0);
    const telegram = await (
      await fetch(`${state.telegramApiBaseUrl}/__control`)
    ).json();
    expect(telegram.documentUploads).toHaveLength(1);
    expect(telegram.documentUploads[0].chatId).toBe(state.staffChannelId);
    expect(Buffer.from(telegram.documentUploads[0].contentBase64, "base64")).toEqual(
      original,
    );
    const caption = String(telegram.documentUploads[0].caption);
    expect(caption).not.toContain(reference);
    expect(caption).not.toContain("Secret archive title");
    expect(caption).not.toContain(String(originalFile.storage_path));
    const mirrored = await client.query(
      `SELECT m.channel_id, m.message_id, m.sent_at
       FROM orders_documentmirror m WHERE m.id = $1`,
      [mirrors.rows[0].id],
    );
    expect(mirrored.rows[0]).toMatchObject({ channel_id: state.staffChannelId });
    expect(mirrored.rows[0].message_id).toBeGreaterThan(0);
    expect(mirrored.rows[0].sent_at).not.toBeNull();

    const revision = await client.query(
      `INSERT INTO revisions_revision (order_id, reference, fee, status)
       VALUES ($1, 'revision-confirmed-990305', 0, 'confirmed')
       RETURNING id::int AS id`,
      [orderId],
    );
    const revisionId = revision.rows[0].id as number;
    const revised = buildZip([
      { name: "main.pdf", content: pdf("REVISED MAIN") },
      { name: "main.docx", content: docx() },
      { name: "slides.pdf", content: pdf("REVISED SLIDES") },
      { name: "slides.html", content: html("REVISED") },
    ]);
    const revisedUpload = await postAdminMultipart(
      state,
      path,
      session,
      await fetchAdminPage(state, path, session),
      {
        expected_version: "2",
        correlation_key: "revision-key-990305",
        revision_id: String(revisionId),
      },
      { field: "archive", name: "revision.zip", content: revised },
    );
    expect(revisedUpload.status, revisedUpload.html.slice(0, 300)).toBe(302);

    const all = await client.query(
      `SELECT f.reference, f.version, f.revision_id, f.checksum, f.size,
              f.storage_path, o.version AS order_version
       FROM orders_filereference f JOIN orders_order o ON o.id = f.order_id
       WHERE f.order_id = $1 AND f.purpose = 'archive'
       ORDER BY f.id`,
      [orderId],
    );
    expect(all.rows).toHaveLength(2);
    expect(all.rows[0]).toMatchObject({
      reference: originalFile.reference,
      version: 2,
      revision_id: null,
      checksum: originalChecksum,
      size: original.length,
      storage_path: originalFile.storage_path,
      order_version: 3,
    });
    expect(readFileSync(all.rows[0].storage_path)).toEqual(original);
    expect(all.rows[1]).toMatchObject({
      version: 3,
      revision_id: revisionId,
      checksum: createHash("sha256").update(revised).digest("hex"),
      size: revised.length,
      order_version: 3,
    });
    expect(all.rows[1].reference).not.toBe(all.rows[0].reference);
    expect(all.rows[1].storage_path).not.toBe(all.rows[0].storage_path);
    expect(readFileSync(all.rows[1].storage_path)).toEqual(revised);

    const secondWork = await client.query(
      `SELECT w.id::int AS id, w.effect_key, w.status, w.payload
       FROM outbox_outboxwork w
       WHERE w.work_type = 'document_mirror'
         AND w.payload->>'document_reference' = $1`,
      [all.rows[1].reference],
    );
    expect(secondWork.rows).toHaveLength(1);
    expect(secondWork.rows[0].payload).toEqual({
      order_reference: reference,
      document_reference: all.rows[1].reference,
      version: 3,
      purpose: "archive",
    });
    const allWorks = await client.query(
      `SELECT count(*)::int AS works FROM outbox_outboxwork
       WHERE work_type = 'document_mirror'
         AND payload->>'order_reference' = $1`,
      [reference],
    );
    expect(allWorks.rows).toEqual([{ works: 2 }]);
    const revisionAudit = await client.query(
      `SELECT before, after FROM audit_manageraction
       WHERE correlation_key = $1`,
      ["revision-key-990305"],
    );
    expect(revisionAudit.rows).toHaveLength(1);
    expect(revisionAudit.rows[0].before).toMatchObject({ version: 2 });
    expect(revisionAudit.rows[0].after).toMatchObject({
      version: 3,
      revision_id: revisionId,
      checksum: all.rows[1].checksum,
    });

    await cleanupOrder(client, orderId, reference);
    await client.query(
      "DELETE FROM audit_manageraction WHERE correlation_key IN ($1, $2)",
      ["store-key-990305", "revision-key-990305"],
    );
  } finally {
    await client.end();
  }
}, 120_000);
