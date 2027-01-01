import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import { expect, test } from "vitest";
import {
  createManagerSession,
  fetchAdminPage,
  postAdminForm,
  postAdminMultipart,
} from "../harness/admin";
import { readHarnessState } from "../harness/state";
import { cleanupOrder, validArchive } from "./spec09-ticket03-fixtures";

test("Latest Revision confirmation, 96-hour deadline, revised upload and Audit are connected from Order detail", async () => {
  const state = readHarnessState();
  const control = async (path: string, body: unknown) => {
    const response = await fetch(`${state.telegramApiBaseUrl}${path}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    expect(response.status).toBe(200);
  };
  const submitAt = "2027-01-01T09:00:00Z";
  const confirmAt = "2027-01-01T10:00:00Z";
  const deadline =
    "\u06f1\u06f4\u06f0\u06f5/\u06f1\u06f0/\u06f1\u06f5 \u06f1\u06f3:\u06f3\u06f0";
  await control("/__control/clock", { now: submitAt });
  const session = await createManagerSession("revision-detail-manager-110405");
  const client = new pg.Client({ ...state.database });
  await client.connect();
  let customerId: number | undefined;
  let orderId: number | undefined;
  let unpaidOrderId: number | undefined;
  try {
    customerId = (
      await client.query(
        `INSERT INTO access_customer (telegram_id, display_name)
         VALUES (110405, 'Revision Customer 110405') RETURNING id::int AS id`,
      )
    ).rows[0].id as number;
    const insertDeliveredOrder = async (reference: string): Promise<number> => {
      const row = await client.query(
        `INSERT INTO orders_order
           (customer_id, reference, title, researcher_name, state, offering,
            intake_completed, version)
         VALUES ($1, $2, $3, 'Researcher', 'delivered', 'paper', TRUE, 2)
         RETURNING id::int AS id`,
        [customerId, reference, `Title ${reference}`],
      );
      const id = row.rows[0].id as number;
      const quoteId = (
        await client.query(
          `INSERT INTO quotes_quote (order_id, option, total, duration)
           VALUES ($1, 'standard', 400, 4) RETURNING id::int AS id`,
          [id],
        )
      ).rows[0].id as number;
      await client.query(
        `INSERT INTO payments_paymentobligation (quote_id, kind, amount, status, created_at)
         VALUES ($1, 'deposit', 200, 'paid', now()),
                ($1, 'final_payment', 200, 'paid', now())`,
        [quoteId],
      );
      mkdirSync(state.privateDocumentRoot, { recursive: true });
      const original = validArchive("paper");
      const originalPath = join(
        state.privateDocumentRoot,
        `original-${reference}`,
      );
      writeFileSync(originalPath, original);
      await client.query(
        `INSERT INTO orders_filereference
           (order_id, reference, purpose, available, storage_path, checksum,
            size, version)
         VALUES ($1, $2, 'archive', TRUE, $3, $4, $5, 2)`,
        [
          id,
          `original-${reference}`,
          originalPath,
          createHash("sha256").update(original).digest("hex"),
          original.length,
        ],
      );
      return id;
    };
    orderId = await insertDeliveredOrder("revision-detail-110405");
    await client.query(
      `INSERT INTO revisions_revision
         (order_id, reference, fee, status, eligibility, version, submitted_at,
          fee_settled_at, confirmed_at, due_at, request_text)
       VALUES ($1, 'rev-earlier-110405', 350, 'delivered', 'paid', 1, $2, $2, $2,
               $2::timestamptz + interval '96 hours', 'Earlier amendment text 110405')`,
      [orderId, submitAt],
    );
    const revisionId = (
      await client.query(
        `INSERT INTO revisions_revision
           (order_id, reference, fee, status, eligibility, version, submitted_at,
            request_text)
         VALUES ($1, 'rev-latest-110405', 0, 'awaiting_confirmation', 'free', 2, $2,
                 'Current amendment text 110405')
         RETURNING id::int AS id`,
        [orderId, submitAt],
      )
    ).rows[0].id as number;
    await client.query(
      `INSERT INTO revisions_revisionversion
         (revision_id, version, request_text, document_reference, submitted_at)
       VALUES ($1, 1, 'Earlier amendment text 110405', '', $2),
              ($1, 2, 'Current amendment text 110405', '', $2)`,
      [revisionId, submitAt],
    );
    const detailPath = `/admin/orders/order/${orderId}/change/`;
    const changePath = `/admin/revisions/revision/${revisionId}/change/`;
    const confirmPath = `/admin/revisions/revision/${revisionId}/confirm/`;
    const readyPath = `/admin/revisions/revision/${revisionId}/ready/`;
    const detail = await fetchAdminPage(state, detailPath, session);
    expect(detail.status).toBe(200);
    expect(detail.html).toContain("rev-latest-110405");
    expect(detail.html).not.toContain("rev-earlier-110405");
    expect(detail.html).toContain("Free · 0 Stars");
    expect(detail.html).toContain(changePath);
    expect(detail.html).toContain(confirmPath);
    expect(detail.html).not.toContain(readyPath);

    const revisionChange = await fetchAdminPage(state, changePath, session);
    expect(revisionChange.status).toBe(200);
    expect(revisionChange.html).toContain(detailPath);

    const confirmPage = await fetchAdminPage(state, confirmPath, session);
    expect(confirmPage.status).toBe(200);
    expect(confirmPage.html).toContain("Current amendment text 110405");
    expect(confirmPage.html).toContain("Earlier amendment text 110405");
    expect(confirmPage.html).toContain("Free");
    expect(confirmPage.html).toContain('name="expected_version" value="2"');
    const stale = await postAdminForm(state, confirmPath, session, confirmPage, {
      expected_version: "1",
      correlation_key: "revision-stale-confirm-110405",
    });
    expect(stale.status).toBe(409);
    expect(stale.html).toContain("Latest version is 2");

    await control("/__control/clock", { now: confirmAt });
    const confirmed = await postAdminForm(
      state,
      confirmPath,
      session,
      confirmPage,
      {
        expected_version: "2",
        correlation_key: "revision-confirm-110405",
        reason: "Reviewed amendment",
      },
    );
    expect(confirmed.status, confirmed.html.slice(0, 500)).toBe(302);
    const storedRevision = await client.query(
      `SELECT status, confirmed_at, due_at, version FROM revisions_revision
       WHERE id = $1`,
      [revisionId],
    );
    expect(storedRevision.rows[0]).toEqual({
      status: "confirmed",
      confirmed_at: new Date(confirmAt),
      due_at: new Date("2027-01-05T10:00:00Z"),
      version: 2,
    });
    const confirmedDetail = await fetchAdminPage(state, detailPath, session);
    expect(confirmedDetail.html).toContain("Revision deadline");
    expect(confirmedDetail.html).toContain(deadline);
    expect(confirmedDetail.html).toContain(readyPath);

    unpaidOrderId = await insertDeliveredOrder("revision-unpaid-110405");
    const unpaidRevisionId = (
      await client.query(
        `INSERT INTO revisions_revision
           (order_id, reference, fee, status, eligibility, version, submitted_at,
            request_text)
         VALUES ($1, 'rev-unpaid-110405', 350, 'awaiting_fee', 'paid', 1, $2,
                 'Paid revision text 110405')
         RETURNING id::int AS id`,
        [unpaidOrderId, submitAt],
      )
    ).rows[0].id as number;
    const unpaidDetail = await fetchAdminPage(
      state,
      `/admin/orders/order/${unpaidOrderId}/change/`,
      session,
    );
    expect(unpaidDetail.html).toContain("rev-unpaid-110405");
    expect(unpaidDetail.html).toContain("350 Stars unpaid");
    const unpaidConfirmPath = `/admin/revisions/revision/${unpaidRevisionId}/confirm/`;
    expect(unpaidDetail.html).toContain(unpaidConfirmPath);
    const unpaidPage = await fetchAdminPage(
      state,
      unpaidConfirmPath,
      session,
    );
    const unpaid = await postAdminForm(
      state,
      unpaidConfirmPath,
      session,
      unpaidPage,
      {
        expected_version: "1",
        correlation_key: "revision-unpaid-confirm-110405",
      },
    );
    expect(unpaid.status).toBe(409);
    expect(unpaid.html).toContain("fee is not settled");

    const uploadPath = `/admin/orders/order/${orderId}/archive/`;
    const uploadPage = await fetchAdminPage(state, uploadPath, session);
    expect(uploadPage.status).toBe(200);
    expect(uploadPage.html).toContain(
      `<option value="${revisionId}">rev-latest-110405</option>`,
    );
    const revised = validArchive("paper");
    const uploaded = await postAdminMultipart(
      state,
      uploadPath,
      session,
      uploadPage,
      {
        expected_version: "2",
        correlation_key: "revision-archive-110405",
        revision_id: String(revisionId),
        reason: "Revised delivery",
      },
      { field: "archive", name: "revised.zip", content: revised },
    );
    expect(uploaded.status, uploaded.html.slice(0, 300)).toBe(302);
    const obligations = await client.query(
      `SELECT o.kind, o.amount, o.status
       FROM payments_paymentobligation o
       JOIN quotes_quote q ON q.id = o.quote_id
       WHERE q.order_id = $1 ORDER BY o.kind`,
      [orderId],
    );
    expect(obligations.rows).toEqual([
      { kind: "deposit", amount: 200, status: "paid" },
      { kind: "final_payment", amount: 200, status: "paid" },
    ]);

    const readyPage = await fetchAdminPage(state, readyPath, session);
    expect(readyPage.status).toBe(200);
    expect(readyPage.html).toContain('name="expected_version" value="3"');
    const markedReady = await postAdminForm(
      state,
      readyPath,
      session,
      readyPage,
      {
        expected_version: "3",
        correlation_key: "revision-ready-110405",
        reason: "Revised files complete",
      },
    );
    expect(markedReady.status, markedReady.html.slice(0, 300)).toBe(302);
    const releases = await client.query(
      `SELECT count(*)::int AS count FROM outbox_outboxwork
       WHERE work_type = 'file_release' AND effect_key = $1`,
      ["release:revision-detail-110405:v3"],
    );
    expect(releases.rows[0].count).toBe(1);
    const audits = await client.query(
      `SELECT operation, target_type, target_id, "after"
       FROM audit_manageraction
       WHERE correlation_key IN (
         'revision-confirm-110405',
         'revision-archive-110405',
         'revision-ready-110405'
       ) ORDER BY correlation_key`,
    );
    expect(audits.rows).toHaveLength(3);
    expect(audits.rows[0]).toMatchObject({
      operation: "register_delivery_archive",
      target_type: "order",
      target_id: String(orderId),
    });
    expect(audits.rows[0].after.revision_id).toBe(revisionId);
    expect(audits.rows[1]).toMatchObject({
      operation: "confirm_revision",
      target_type: "revision",
      target_id: String(revisionId),
    });
    expect(audits.rows[2]).toMatchObject({
      operation: "mark_revision_ready",
      target_type: "revision",
      target_id: String(revisionId),
    });
  } finally {
    await client
      .query(
        `DELETE FROM audit_manageraction
         WHERE correlation_key IN (
           'revision-stale-confirm-110405',
           'revision-confirm-110405',
           'revision-unpaid-confirm-110405',
           'revision-archive-110405',
           'revision-ready-110405'
         )`,
      )
      .catch(() => {});
    for (const id of [orderId, unpaidOrderId]) {
      if (id === undefined) continue;
      const reference = (
        await client
          .query("SELECT reference FROM orders_order WHERE id = $1", [id])
          .catch(() => ({ rows: [] as Array<{ reference: string }> }))
      ).rows[0]?.reference as string | undefined;
      await client
        .query(
          `DELETE FROM payments_paymentobligation
           WHERE quote_id IN (
             SELECT id FROM quotes_quote WHERE order_id = $1
           )`,
          [id],
        )
        .catch(() => {});
      await client
        .query("DELETE FROM quotes_quote WHERE order_id = $1", [id])
        .catch(() => {});
      await cleanupOrder(client, id, reference ?? "").catch(() => {});
    }
    if (customerId !== undefined) {
      await client
        .query("DELETE FROM access_customer WHERE id = $1", [customerId])
        .catch(() => {});
    }
    await client.end();
    await control("/__control/clock", { now: null });
  }
}, 90_000);
