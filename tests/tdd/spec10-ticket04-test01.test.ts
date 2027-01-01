import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import { expect, test } from "vitest";
import {
  createManagerSession,
  fetchAdminPage,
} from "../harness/admin";
import { readHarnessState } from "../harness/state";

const makeDocx = () => {
  // Minimal ZIP bytes are enough for a stored revision document fixture.
  const random = Buffer.from("revision-word-private-copy");
  return Buffer.concat([random, Buffer.from("PK\x05\x06".repeat(1))]);
};

test("Manager inspects current request and version history and opening a document is audited without contents", async () => {
  const state = readHarnessState();
  const sender = "104101";
  const orderReference = "revision-dashboard-104101";
  const submitAt = "2026-10-01T12:00:00Z";
  const amendAt = "2026-10-02T12:00:00Z";
  const documentBytes = makeDocx();
  const documentHash = createHash("sha256").update(documentBytes).digest("hex");

  const client = new pg.Client({ ...state.database });
  await client.connect();
  try {
    await client.query(
      `INSERT INTO access_customer (telegram_id, display_name)
       VALUES ($1, $2)`,
      [Number(sender), `مشتری ${sender}`],
    );
    const customerId = (
      await client.query(
        "SELECT id::int AS id FROM access_customer WHERE telegram_id = $1",
        [Number(sender)],
      )
    ).rows[0].id as number;
    const orderId = (
      await client.query(
        `INSERT INTO orders_order
           (customer_id, reference, title, researcher_name, offering, state,
            intake_completed, version)
         VALUES ($1, $2, 'پایان‌نامه', 'پژوهشگر', 'paper', 'delivered', TRUE, 2)
         RETURNING id::int AS id`,
        [customerId, orderReference],
      )
    ).rows[0].id as number;
    const revisionId = (
      await client.query(
        `INSERT INTO revisions_revision
           (order_id, reference, fee, status, eligibility, version,
            submitted_at, request_text, document_reference)
         VALUES ($1, $2, 0, 'awaiting_confirmation', 'free', 2, $3, '', $4)
         RETURNING id::int AS id`,
        [orderId, `rev-dashboard-${sender}`, submitAt, "revision-word-104101"],
      )
    ).rows[0].id as number;
    await client.query(
      `INSERT INTO revisions_revisionversion
         (revision_id, version, request_text, document_reference, submitted_at)
       VALUES ($1, 1, 'نسخه پیش از فایل', '', $2),
              ($1, 2, '', $3, $4)`,
      [revisionId, submitAt, "revision-word-104101", amendAt],
    );
    const storagePath = join(state.privateDocumentRoot, "revision-word-104101.docx");
    mkdirSync(state.privateDocumentRoot, { recursive: true });
    writeFileSync(storagePath, documentBytes);
    const documentId = (
      await client.query(
        `INSERT INTO orders_filereference
           (order_id, reference, purpose, available, storage_path, checksum,
            size, version, revision_id)
         VALUES ($1, $2, 'revision', TRUE, $3, $4, $5, 2, $6)
         RETURNING id::int AS id`,
        [
          orderId,
          "revision-word-104101",
          storagePath,
          documentHash,
          documentBytes.length,
          revisionId,
        ],
      )
    ).rows[0].id as number;

    const manager = await createManagerSession("revision-dashboard-manager");
    const staff = await createManagerSession("revision-dashboard-staff");
    await client.query(
      "UPDATE auth_user SET is_superuser = FALSE WHERE username = $1",
      ["revision-dashboard-staff"],
    );

    const confirmPath = `/admin/revisions/revision/${revisionId}/confirm/`;
    const changePath = `/admin/revisions/revision/${revisionId}/change/`;
    const downloadPath = `/admin/revisions/revision/${revisionId}/documents/${documentId}/`;
    expect((await fetchAdminPage(state, confirmPath)).status).toBe(302);
    expect((await fetchAdminPage(state, confirmPath, staff)).status).toBe(403);
    expect((await fetchAdminPage(state, changePath, staff)).status).toBe(403);
    expect((await fetchAdminPage(state, downloadPath, staff)).status).toBe(403);

    const page = await fetchAdminPage(state, confirmPath, manager);
    expect(page.status).toBe(200);
    expect(page.html).toContain("نسخه پیش از فایل");
    expect(page.html).toContain("Version 1");
    expect(page.html).toContain("Version 2");
    expect(page.html).toContain("Free");
    expect(page.html).toContain('name="expected_version" value="2"');
    expect(page.html).toContain(downloadPath);

    const change = await fetchAdminPage(state, changePath, manager);
    expect(change.status).toBe(200);
    expect(change.html).toContain("Version 1");
    expect(change.html).toContain("Free");

    const downloaded = await fetch(`${state.baseUrl}${downloadPath}`, {
      headers: { Cookie: `sessionid=${manager}` },
    });
    expect(downloaded.status).toBe(200);
    expect(Buffer.from(await downloaded.arrayBuffer())).toEqual(documentBytes);
    expect(downloaded.headers.get("content-disposition")).toContain("attachment");

    const audits = await client.query(
      `SELECT manager_id, target_type, target_id, operation, before, after
       FROM audit_manageraction WHERE operation = 'download_revision_document'`,
    );
    expect(audits.rows).toHaveLength(1);
    const audit = audits.rows[0];
    expect(audit.target_type).toBe("file_reference");
    expect(audit.target_id).toBe(String(documentId));
    expect(audit.after).toMatchObject({
      order_reference: orderReference,
      revision_reference: `rev-dashboard-${sender}`,
      version: 2,
    });
    const serialized = JSON.stringify({ before: audit.before, after: audit.after });
    expect(serialized).not.toContain("نسخه پیش از فایل");
    expect(serialized).not.toContain(storagePath);
    expect(serialized).not.toContain(documentHash);
  } finally {
    await client.end();
  }
}, 60_000);
