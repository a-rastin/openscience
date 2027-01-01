import pg from "pg";
import { expect, test } from "vitest";
import {
  createManagerSession,
  fetchAdminPage,
  postAdminMultipart,
} from "../harness/admin";
import { readHarnessState } from "../harness/state";
import { buildZip, pdf, validArchive } from "./spec09-ticket03-fixtures";

test("Manager registers a revised ZIP for a confirmed Revision, rejects invalid uploads and preserves earlier versions", async () => {
  const state = readHarnessState();
  const sender = "105001";
  const reference = "revision-archive-105001";
  const orderIdRef = `${reference}-order`;
  const client = new pg.Client({
    ...state.database,
    database: state.database.name,
  });
  await client.connect();
  try {
    const customer = await client.query(
      "SELECT id::int AS id FROM access_customer WHERE telegram_id = $1",
      [Number(sender)],
    );
    let customerId = customer.rows[0]?.id as number | undefined;
    if (customerId === undefined) {
      customerId = (
        await client.query(
          "INSERT INTO access_customer (telegram_id, display_name) VALUES ($1, $2) RETURNING id::int AS id",
          [Number(sender), `مشتری ${sender}`],
        )
      ).rows[0].id as number;
    }
    const order = await client.query(
      `INSERT INTO orders_order
         (customer_id, reference, title, researcher_name, offering, state,
          intake_completed, version)
       VALUES ($1, $2, 'Rev order', 'Researcher', 'paper', 'delivered', TRUE, 3)
       RETURNING id::int AS id`,
      [customerId, orderIdRef],
    );
    const orderId = order.rows[0].id as number;
    const originalArchiveId = (
      await client.query(
        `INSERT INTO orders_filereference
           (order_id, reference, purpose, available, version)
         VALUES ($1, $2, 'archive', TRUE, 2) RETURNING id::int AS id`,
        [orderId, `original-${reference}`],
      )
    ).rows[0].id as number;
    await client.query(
      `INSERT INTO orders_deliverysend
         (order_id, file_reference_id, version, recipient_telegram_id, message_id, sent_at)
       VALUES ($1, $2, 2, $3, 801, '2026-09-20T08:30:00Z')`,
      [orderId, originalArchiveId, Number(sender)],
    );
    const earlierRevisionId = (
      await client.query(
        `INSERT INTO revisions_revision
           (order_id, reference, fee, status, eligibility, version, submitted_at,
            confirmed_at, due_at, request_text)
         VALUES ($1, $2, 0, 'delivered', 'free', 1, '2026-10-01T12:00:00Z',
                 '2027-01-01T10:00:00Z', '2027-01-05T10:00:00Z', 'پیشین')
         RETURNING id::int AS id`,
        [orderId, `rev-earlier-${sender}`],
      )
    ).rows[0].id as number;
    const earlierArchiveId = (
      await client.query(
        `INSERT INTO orders_filereference
           (order_id, reference, purpose, available, version, revision_id)
         VALUES ($1, $2, 'archive', TRUE, 3, $3) RETURNING id::int AS id`,
        [orderId, `earlier-${reference}`, earlierRevisionId],
      )
    ).rows[0].id as number;
    const revisionId = (
      await client.query(
        `INSERT INTO revisions_revision
           (order_id, reference, fee, status, eligibility, version, submitted_at,
            confirmed_at, due_at, request_text)
         VALUES ($1, $2, 350, 'confirmed', 'paid', 1, '2026-10-01T12:00:00Z',
                 '2027-01-01T10:00:00Z', '2027-01-05T10:00:00Z', 'اصلاحیه')
         RETURNING id::int AS id`,
        [orderId, `rev-current-${sender}`],
      )
    ).rows[0].id as number;
    const otherOrderId = (
      await client.query(
        `INSERT INTO orders_order
           (customer_id, reference, title, researcher_name, offering, state,
            intake_completed, version)
         VALUES ($1, $2, 'Other', 'Researcher', 'paper', 'delivered', TRUE, 2)
         RETURNING id::int AS id`,
        [customerId, `revision-archive-other-${sender}`],
      )
    ).rows[0].id as number;
    const otherRevisionId = (
      await client.query(
        `INSERT INTO revisions_revision
           (order_id, reference, fee, status, eligibility, version, submitted_at)
         VALUES ($1, $2, 0, 'confirmed', 'free', 1, '2026-10-01T12:00:00Z')
         RETURNING id::int AS id`,
        [otherOrderId, `rev-other-${sender}`],
      )
    ).rows[0].id as number;
    const unconfirmedOrderId = (
      await client.query(
        `INSERT INTO orders_order
           (customer_id, reference, title, researcher_name, offering, state,
            intake_completed, version)
         VALUES ($1, $2, 'Unconfirmed', 'Researcher', 'paper', 'delivered', TRUE, 2)
         RETURNING id::int AS id`,
        [customerId, `revision-archive-unconfirmed-${sender}`],
      )
    ).rows[0].id as number;
    const unconfirmedRevisionId = (
      await client.query(
        `INSERT INTO revisions_revision
           (order_id, reference, fee, status, eligibility, version, submitted_at)
         VALUES ($1, $2, 0, 'awaiting_confirmation', 'free', 1, '2026-10-01T12:00:00Z')
         RETURNING id::int AS id`,
        [unconfirmedOrderId, `rev-unconfirmed-${sender}`],
      )
    ).rows[0].id as number;

    const session = await createManagerSession("revision-archive-manager-105001");
    const uploadPath = `/admin/orders/order/${orderId}/archive/`;
    const page = await fetchAdminPage(state, uploadPath, session);
    expect(page.status).toBe(200);

    const incomplete = await postAdminMultipart(
      state,
      uploadPath,
      session,
      page,
      {
        expected_version: "3",
        correlation_key: "s10-05-incomplete",
        revision_id: String(revisionId),
      },
      {
        field: "archive",
        name: "revised.zip",
        content: buildZip([{ name: "main.pdf", content: pdf("ONLY") }]),
      },
    );
    expect(incomplete.status).toBe(400);

    const mismatched = await postAdminMultipart(
      state,
      uploadPath,
      session,
      page,
      {
        expected_version: "3",
        correlation_key: "s10-05-mismatch",
        revision_id: String(otherRevisionId),
      },
      { field: "archive", name: "revised.zip", content: validArchive("paper") },
    );
    expect(mismatched.status).toBe(409);

    const unconfirmedPath = `/admin/orders/order/${unconfirmedOrderId}/archive/`;
    const unconfirmedPage = await fetchAdminPage(state, unconfirmedPath, session);
    const unconfirmed = await postAdminMultipart(
      state,
      unconfirmedPath,
      session,
      unconfirmedPage,
      {
        expected_version: "2",
        correlation_key: "s10-05-unconfirmed",
        revision_id: String(unconfirmedRevisionId),
      },
      { field: "archive", name: "revised.zip", content: validArchive("paper") },
    );
    expect(unconfirmed.status).toBe(409);

    let orderRow = await client.query(
      "SELECT version FROM orders_order WHERE id = $1",
      [orderId],
    );
    expect(orderRow.rows[0].version).toBe(3);
    const rejectedArchives = await client.query(
      "SELECT count(*)::int AS count FROM orders_filereference WHERE revision_id = ANY($1::int[])",
      [[revisionId, otherRevisionId, unconfirmedRevisionId]],
    );
    expect(rejectedArchives.rows[0].count).toBe(0);

    const revisedBytes = validArchive("paper");
    const uploaded = await postAdminMultipart(
      state,
      uploadPath,
      session,
      page,
      {
        expected_version: "3",
        correlation_key: "s10-05-revised",
        revision_id: String(revisionId),
      },
      { field: "archive", name: "revised.zip", content: revisedBytes },
    );
    expect(uploaded.status, uploaded.html.slice(0, 500)).toBe(302);
    orderRow = await client.query(
      "SELECT version FROM orders_order WHERE id = $1",
      [orderId],
    );
    expect(orderRow.rows[0].version).toBe(4);
    const revised = await client.query(
      `SELECT version, available, revision_id::int AS revision_id, size
       FROM orders_filereference WHERE order_id = $1 AND revision_id = $2`,
      [orderId, revisionId],
    );
    expect(revised.rows).toHaveLength(1);
    expect(revised.rows[0]).toMatchObject({
      version: 4,
      available: true,
      revision_id: revisionId,
      size: revisedBytes.length,
    });
    const preserved = await client.query(
      `SELECT id::int AS id, version FROM orders_filereference
       WHERE id = ANY($1::int[]) ORDER BY id`,
      [[originalArchiveId, earlierArchiveId]],
    );
    expect(preserved.rows).toEqual([
      { id: earlierArchiveId, version: 3 },
      { id: originalArchiveId, version: 2 },
    ]);
    const sends = await client.query(
      "SELECT count(*)::int AS count FROM orders_deliverysend WHERE order_id = $1",
      [orderId],
    );
    expect(sends.rows[0].count).toBe(1);

    const change = await fetchAdminPage(
      state,
      `/admin/revisions/revision/${revisionId}/change/`,
      session,
    );
    expect(change.status).toBe(200);
    expect(change.html).toContain("Mark revised files ready");
    expect(change.html).toContain(
      `/admin/revisions/revision/${revisionId}/ready/`,
    );
  } finally {
    await client.end();
  }
}, 60_000);
