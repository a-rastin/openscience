import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import { expect, test } from "vitest";
import {
  createManagerSession,
  dashboardBaseUrl,
  fetchAdminPage,
} from "../harness/admin";
import { sendRequest } from "../harness/http";
import { readHarnessState } from "../harness/state";

const makeDocx = () => {
  const random = Buffer.from("revision-word-private-copy-110401");
  return Buffer.concat([random, Buffer.from("PK\x05\x06")]);
};

test("Document downloads authorize session, target and document version and audit exact unchanged bytes", async () => {
  const state = readHarnessState();
  const manager = "download-manager-110401";
  const staff = "download-staff-110401";
  const session = await createManagerSession(manager);
  const staffSession = await createManagerSession(staff);
  const client = new pg.Client({ ...state.database });
  await client.connect();
  const customerIds: number[] = [];
  const orderIds: number[] = [];
  try {
    await client.query(
      "UPDATE auth_user SET is_superuser = FALSE WHERE username = $1",
      [staff],
    );
    const customerId = (
      await client.query(
        `INSERT INTO access_customer (telegram_id, display_name)
         VALUES (110401, 'Download Customer 110401') RETURNING id::int AS id`,
      )
    ).rows[0].id as number;
    customerIds.push(customerId);
    const insertOrder = async (reference: string, orderState: string) => {
      const row = await client.query(
        `INSERT INTO orders_order
           (customer_id, reference, title, researcher_name, state, offering,
            intake_completed, version)
         VALUES ($1, $2, $3, 'Researcher', $4, 'thesis', TRUE, 1)
         RETURNING id::int AS id`,
        [customerId, reference, `Title ${reference}`, orderState],
      );
      const id = row.rows[0].id as number;
      orderIds.push(id);
      return id;
    };
    const orderId = await insertOrder("download-order-110401", "awaiting_review");
    const otherOrderId = await insertOrder(
      "download-other-110401",
      "awaiting_review",
    );
    const draftId = (
      await client.query(
        `INSERT INTO orders_intakedraft
           (customer_id, order_id, reference, offering, current_step, status,
            created_at, updated_at)
         VALUES ($1, $2, 'download-draft-110401', 'thesis', 'completed',
                 'completed', now(), now())
         RETURNING id::int AS id`,
        [customerId, orderId],
      )
    ).rows[0].id as number;
    mkdirSync(state.privateDocumentRoot, { recursive: true });
    const sourceBytes = Buffer.from("%PDF-1.4\nSOURCE-BYTES-110401\n%%EOF\n");
    const sourcePath = join(state.privateDocumentRoot, "source-110401");
    writeFileSync(sourcePath, sourceBytes);
    const sourceId = (
      await client.query(
        `INSERT INTO orders_filereference
           (order_id, reference, purpose, available, storage_path, checksum,
            size, version)
         VALUES ($1, 'source-110401', 'proposal', TRUE, $2, $3, $4, 1)
         RETURNING id::int AS id`,
        [
          orderId,
          sourcePath,
          createHash("sha256").update(sourceBytes).digest("hex"),
          sourceBytes.length,
        ],
      )
    ).rows[0].id as number;
    await client.query(
      `INSERT INTO orders_intakeanswer (draft_id, field, value)
       VALUES ($1, 'proposal', to_jsonb($2::text))`,
      [draftId, "source-110401"],
    );
    const sourcePathUrl = `/admin/orders/order/${orderId}/documents/${sourceId}/`;
    expect((await fetchAdminPage(state, sourcePathUrl)).status).toBe(302);
    expect((await fetchAdminPage(state, sourcePathUrl, staffSession)).status).toBe(
      403,
    );
    const download = await sendRequest(
      `${dashboardBaseUrl(state)}${sourcePathUrl}`,
      { headers: { Cookie: `sessionid=${session}` } },
    );
    expect(download.status).toBe(200);
    expect(download.body).toEqual(sourceBytes);
    const actions = await client.query(
      `SELECT u.username, target_type, target_id, operation, before, "after"
       FROM audit_manageraction a JOIN auth_user u ON u.id = a.manager_id
       WHERE a.operation = 'download_order_document'`,
    );
    expect(actions.rows).toHaveLength(1);
    expect(actions.rows[0]).toMatchObject({
      username: manager,
      target_type: "file_reference",
      target_id: String(sourceId),
    });
    const serialized = JSON.stringify({
      before: actions.rows[0].before,
      after: actions.rows[0].after,
    });
    expect(serialized).not.toContain(sourcePath);

    const mismatched = `/admin/orders/order/${otherOrderId}/documents/${sourceId}/`;
    expect(
      (await fetchAdminPage(state, mismatched, session)).status,
    ).toBe(404);
    await client.query(
      `INSERT INTO orders_documentdeletion
         (file_reference_id, deleted_at, deleted_by_id, reason, created_at)
       VALUES ($1, now(), (SELECT id FROM auth_user WHERE username = $2), 'Retention', now())`,
      [sourceId, manager],
    );
    expect(
      (await fetchAdminPage(state, sourcePathUrl, session)).status,
    ).toBe(404);
    expect(
      (
        await client.query(
          `SELECT count(*)::int AS count FROM audit_manageraction
           WHERE operation = 'download_order_document'`,
        )
      ).rows[0].count,
    ).toBe(1);

    const revisionOrderId = (
      await client.query(
        `INSERT INTO orders_order
           (customer_id, reference, title, researcher_name, state, offering,
            intake_completed, version)
         VALUES ($1, 'download-revision-110401', 'Revision order', 'Researcher',
                 'delivered', 'paper', TRUE, 2)
         RETURNING id::int AS id`,
        [customerId],
      )
    ).rows[0].id as number;
    orderIds.push(revisionOrderId);
    const revisionId = (
      await client.query(
        `INSERT INTO revisions_revision
           (order_id, reference, fee, status, eligibility, version,
            submitted_at, request_text, document_reference)
         VALUES ($1, 'download-rev-110401', 0, 'awaiting_confirmation', 'free',
                 2, '2027-01-01T10:00:00Z', '', 'revision-doc-110401')
         RETURNING id::int AS id`,
        [revisionOrderId],
      )
    ).rows[0].id as number;
    await client.query(
      `INSERT INTO revisions_revisionversion
         (revision_id, version, request_text, document_reference, submitted_at)
       VALUES ($1, 1, 'Earlier revision text 110401', '', '2027-01-01T10:00:00Z'),
              ($1, 2, '', 'revision-doc-110401', '2027-01-01T10:00:00Z')`,
      [revisionId],
    );
    const documentBytes = makeDocx();
    const revisionPath = join(state.privateDocumentRoot, "revision-doc-110401");
    writeFileSync(revisionPath, documentBytes);
    const revisionDocumentId = (
      await client.query(
        `INSERT INTO orders_filereference
           (order_id, reference, purpose, available, storage_path, checksum,
            size, version, revision_id)
         VALUES ($1, 'revision-doc-110401', 'revision', TRUE, $2, $3, $4, 3, $5)
         RETURNING id::int AS id`,
        [
          revisionOrderId,
          revisionPath,
          createHash("sha256").update(documentBytes).digest("hex"),
          documentBytes.length,
          revisionId,
        ],
      )
    ).rows[0].id as number;
    const revisionUrl = `/admin/revisions/revision/${revisionId}/documents/${revisionDocumentId}/`;
    const staleVersion = await fetchAdminPage(state, revisionUrl, session);
    expect(staleVersion.status).toBe(404);
    await client.query(
      "UPDATE orders_filereference SET version = 2 WHERE id = $1",
      [revisionDocumentId],
    );
    const revisionDownload = await sendRequest(
      `${dashboardBaseUrl(state)}${revisionUrl}`,
      { headers: { Cookie: `sessionid=${session}` } },
    );
    expect(revisionDownload.status).toBe(200);
    expect(revisionDownload.body).toEqual(documentBytes);
    const revisionAudits = await client.query(
      `SELECT target_type, target_id, operation, "after"
       FROM audit_manageraction
       WHERE operation = 'download_revision_document'`,
    );
    expect(revisionAudits.rows).toHaveLength(1);
    expect(revisionAudits.rows[0]).toMatchObject({
      target_type: "file_reference",
      target_id: String(revisionDocumentId),
      after: {
        order_reference: "download-revision-110401",
        revision_reference: "download-rev-110401",
        version: 2,
      },
    });
  } finally {
    await client
      .query(
        `DELETE FROM audit_manageraction
         WHERE operation IN ('download_order_document', 'download_revision_document')`,
      )
      .catch(() => {});
    if (orderIds.length > 0) {
      await client
        .query(
          `DELETE FROM orders_documentdeletion
           WHERE file_reference_id IN (
             SELECT id FROM orders_filereference WHERE order_id = ANY($1)
           )`,
          [orderIds],
        )
        .catch(() => {});
      await client
        .query(
          `DELETE FROM orders_intakeanswer
           WHERE draft_id IN (
             SELECT id FROM orders_intakedraft WHERE order_id = ANY($1)
           )`,
          [orderIds],
        )
        .catch(() => {});
      await client
        .query("DELETE FROM orders_intakedraft WHERE order_id = ANY($1)", [
          orderIds,
        ])
        .catch(() => {});
      await client
        .query("DELETE FROM orders_filereference WHERE order_id = ANY($1)", [
          orderIds,
        ])
        .catch(() => {});
      await client
        .query("DELETE FROM revisions_revision WHERE order_id = ANY($1)", [
          orderIds,
        ])
        .catch(() => {});
      await client
        .query("DELETE FROM orders_order WHERE id = ANY($1)", [orderIds])
        .catch(() => {});
    }
    if (customerIds.length > 0) {
      await client
        .query("DELETE FROM access_customer WHERE id = ANY($1)", [customerIds])
        .catch(() => {});
    }
    await client.end();
  }
}, 60_000);
