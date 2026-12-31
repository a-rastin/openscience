import pg from "pg";
import { expect, test } from "vitest";
import {
  createManagerSession,
  fetchAdminPage,
  postAdminMultipart,
} from "../harness/admin";
import { readHarnessState } from "../harness/state";
import { validArchive } from "./spec09-ticket03-fixtures";

test("A Manager uploads a complete accepted Order ZIP while unauthorized, unaccepted, unconfirmed Revision and stale submissions are rejected and consent is shown", async () => {
  const state = readHarnessState();
  const client = new pg.Client({ ...state.database, database: state.database.name });
  await client.connect();
  try {
    const customer = await client.query(
      `INSERT INTO access_customer (telegram_id, display_name, created_at, wallet_version)
       VALUES (990301, 'مشتری ۹۹۰۳۰۱', NOW(), 0) RETURNING id::int AS id`,
    );
    const customerId = customer.rows[0].id as number;

    const accepted = await client.query(
      `INSERT INTO orders_order
       (customer_id, reference, title, researcher_name, state, offering, version, intake_completed)
       VALUES ($1, 'archive-order-990301', 'Archive title 990301', 'Researcher 990301',
               'accepted', 'thesis_proposal', 1, TRUE)
       RETURNING id::int AS id`,
      [customerId],
    );
    const orderId = accepted.rows[0].id as number;
    const wording = "متن رضایت داده‌های مصنوعی ۹۹۰۳۰۱";
    await client.query(
      `INSERT INTO orders_syntheticdataconsent
       (order_id, customer_id, wording, wording_version, accepted_at)
       VALUES ($1, $2, $3, 3, '2027-01-05T08:30:00Z')`,
      [orderId, customerId, wording],
    );
    const archive = validArchive("thesis_proposal");

    const path = `/admin/orders/order/${orderId}/archive/`;
    expect((await fetchAdminPage(state, path)).status).toBe(302);

    const manager = "archive-manager-990301";
    const session = await createManagerSession(manager);
    const staff = "archive-staff-990301";
    const staffSession = await createManagerSession(staff);
    await client.query("UPDATE auth_user SET is_superuser = FALSE WHERE username = $1", [
      staff,
    ]);
    expect((await fetchAdminPage(state, path, staffSession)).status).toBe(403);

    const page = await fetchAdminPage(state, path, session);
    expect(page.status).toBe(200);
    expect(page.html).toContain(wording);
    expect(page.html).toContain("Version 3");
    expect(page.html).toContain("2027-01-05T08:30:00+00:00");
    expect(page.html).toContain('name="expected_version" value="1"');
    expect(page.html).toContain('name="correlation_key"');
    expect(page.html).toContain('name="archive"');

    const denied = await postAdminMultipart(
      state,
      path,
      staffSession,
      page,
      { expected_version: "1", correlation_key: "unauthorized-990301" },
      { field: "archive", name: "delivery.zip", content: archive },
    );
    expect(denied.status).toBe(403);

    const unaccepted = await client.query(
      `INSERT INTO orders_order
       (customer_id, reference, title, researcher_name, state, offering, version, intake_completed)
       VALUES ($1, 'archive-unaccepted-990301', 'Unaccepted 990301', '',
               'awaiting_review', 'paper', 4, TRUE)
       RETURNING id::int AS id`,
      [customerId],
    );
    const unacceptedId = unaccepted.rows[0].id as number;
    const unacceptedPath = `/admin/orders/order/${unacceptedId}/archive/`;
    const unacceptedPage = await fetchAdminPage(state, unacceptedPath, session);
    expect(unacceptedPage.status).toBe(200);
    const rejectedUnaccepted = await postAdminMultipart(
      state,
      unacceptedPath,
      session,
      unacceptedPage,
      { expected_version: "4", correlation_key: "unaccepted-990301" },
      { field: "archive", name: "delivery.zip", content: archive },
    );
    expect(rejectedUnaccepted.status).toBe(409);

    const unconfirmed = await client.query(
      `INSERT INTO revisions_revision (order_id, reference, fee, status)
       VALUES ($1, 'revision-unconfirmed-990301', 0, 'awaiting_confirmation')
       RETURNING id::int AS id`,
      [orderId],
    );
    const rejectedRevision = await postAdminMultipart(
      state,
      path,
      session,
      page,
      {
        expected_version: "1",
        correlation_key: "unconfirmed-revision-990301",
        revision_id: String(unconfirmed.rows[0].id),
      },
      { field: "archive", name: "delivery.zip", content: archive },
    );
    expect(rejectedRevision.status).toBe(409);

    const staleOrder = await client.query(
      `INSERT INTO orders_order
       (customer_id, reference, title, researcher_name, state, offering, version, intake_completed)
       VALUES ($1, 'archive-stale-990301', 'Stale 990301', '',
               'accepted', 'paper', 5, TRUE)
       RETURNING id::int AS id`,
      [customerId],
    );
    const stalePath = `/admin/orders/order/${staleOrder.rows[0].id}/archive/`;
    const stalePage = await fetchAdminPage(state, stalePath, session);
    const rejectedStale = await postAdminMultipart(
      state,
      stalePath,
      session,
      stalePage,
      { expected_version: "4", correlation_key: "stale-990301" },
      { field: "archive", name: "delivery.zip", content: archive },
    );
    expect(rejectedStale.status).toBe(409);
    expect(rejectedStale.html).toContain("Latest version is 5");

    const rejectedRows = await client.query(
      `SELECT
         (SELECT count(*)::int FROM orders_filereference
          WHERE order_id IN ($1, $2)) AS archives,
         (SELECT count(*)::int FROM orders_documentmirror m
          JOIN orders_filereference f ON f.id = m.file_reference_id
          WHERE f.order_id IN ($1, $2)) AS mirrors,
         (SELECT count(*)::int FROM audit_manageraction
          WHERE correlation_key IN ($3, $4, $5, $6)) AS audits,
         (SELECT count(*)::int FROM outbox_outboxwork
          WHERE payload->>'order_reference' IN (
            SELECT reference FROM orders_order WHERE id IN ($1, $2)
          )) AS works`,
      [
        unacceptedId,
        staleOrder.rows[0].id,
        "unauthorized-990301",
        "unaccepted-990301",
        "unconfirmed-revision-990301",
        "stale-990301",
      ],
    );
    expect(rejectedRows.rows).toEqual([{ archives: 0, mirrors: 0, audits: 0, works: 0 }]);

    const uploaded = await postAdminMultipart(
      state,
      path,
      session,
      page,
      { expected_version: "1", correlation_key: "accepted-990301" },
      { field: "archive", name: "delivery.zip", content: archive },
    );
    expect(uploaded.status, uploaded.html.slice(0, 500)).toBe(302);
    const stored = await client.query(
      `SELECT f.purpose, f.version, f.available, f.revision_id, o.version AS order_version
       FROM orders_filereference f JOIN orders_order o ON o.id = f.order_id
       WHERE f.order_id = $1 AND f.purpose = 'archive'`,
      [orderId],
    );
    expect(stored.rows).toEqual([
      {
        purpose: "archive",
        version: 2,
        available: true,
        revision_id: null,
        order_version: 2,
      },
    ]);
    await client.query(
      `DELETE FROM audit_manageraction WHERE target_id = $1 AND target_type = 'order'`,
      [String(orderId)],
    );
    await client.query(
      "DELETE FROM outbox_outboxwork WHERE payload->>'order_reference' IN (SELECT reference FROM orders_order WHERE id IN ($1, $2, $3))",
      [orderId, unacceptedId, staleOrder.rows[0].id],
    );
    await client.query(
      "DELETE FROM orders_order WHERE id IN ($1, $2, $3)",
      [orderId, unacceptedId, staleOrder.rows[0].id],
    );
  } finally {
    await client.end();
  }
}, 60_000);
