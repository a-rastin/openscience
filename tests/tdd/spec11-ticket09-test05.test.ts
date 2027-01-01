import pg from "pg";
import { expect, test } from "vitest";
import {
  createManagerSession,
  fetchAdminPage,
} from "../harness/admin";
import { readHarnessState } from "../harness/state";

test("Work lists filter mixed records by state and deadline and are backed by indexes", async () => {
  const state = readHarnessState();
  const setClock = (now: unknown) =>
    fetch(`${state.telegramApiBaseUrl}/__control/clock`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ now }),
    });
  expect((await setClock("2027-01-05T10:00:00Z")).status).toBe(200);
  const session = await createManagerSession("filter-manager-110905");
  const client = new pg.Client({ ...state.database });
  await client.connect();
  let customerId: number | undefined;
  const orderIds: number[] = [];
  const revisionIds: number[] = [];
  try {
    customerId = (
      await client.query(
        `INSERT INTO access_customer (telegram_id, display_name)
         VALUES (110905, 'Filter Customer 110905')
         RETURNING id::int AS id`,
      )
    ).rows[0].id as number;
    const insertOrder = async (
      reference: string,
      orderState: string,
      dueAt: string | null,
    ) => {
      const id = (
        await client.query(
          `INSERT INTO orders_order
             (customer_id, reference, title, researcher_name, state, offering,
              intake_completed, version, due_at)
           VALUES ($1, $2, $3, 'Researcher', $4, 'paper', TRUE, 1, $5)
           RETURNING id::int AS id`,
          [customerId, reference, `Title ${reference}`, orderState, dueAt],
        )
      ).rows[0].id as number;
      orderIds.push(id);
      return id;
    };
    const insertRevision = async (
      orderId: number,
      reference: string,
      status: string,
      dueAt: string,
    ) => {
      const id = (
        await client.query(
          `INSERT INTO revisions_revision
             (order_id, reference, fee, status, fee_settled_at, version,
              submitted_at, confirmed_at, due_at, eligibility, request_text)
           VALUES ($1, $2, 0, $3, '2027-01-01T10:00:00Z', 1,
                   '2027-01-01T09:00:00Z', '2027-01-01T10:00:00Z', $4,
                   'free', $5)
           RETURNING id::int AS id`,
          [orderId, reference, status, dueAt, `Text ${reference}`],
        )
      ).rows[0].id as number;
      revisionIds.push(id);
      return id;
    };
    await insertOrder(
      "filter-accepted-overdue-110905",
      "accepted",
      "2027-01-03T10:00:00Z",
    );
    await insertOrder(
      "filter-accepted-future-110905",
      "accepted",
      "2027-01-07T10:00:00Z",
    );
    await insertOrder("filter-accepted-none-110905", "accepted", null);
    await insertOrder(
      "filter-review-overdue-110905",
      "awaiting_review",
      "2027-01-03T10:00:00Z",
    );
    const revisionOrderId = await insertOrder(
      "filter-revision-order-110905",
      "delivered",
      null,
    );
    const upcomingOrderId = await insertOrder(
      "filter-upcoming-revision-order-110905",
      "delivered",
      null,
    );
    const awaitingOrderId = await insertOrder(
      "filter-awaiting-revision-order-110905",
      "delivered",
      null,
    );
    await insertRevision(
      revisionOrderId,
      "filter-rev-overdue-110905",
      "confirmed",
      "2027-01-03T10:00:00Z",
    );
    await insertRevision(
      upcomingOrderId,
      "filter-rev-upcoming-110905",
      "confirmed",
      "2027-01-07T10:00:00Z",
    );
    await insertRevision(
      awaitingOrderId,
      "filter-rev-awaiting-110905",
      "awaiting_confirmation",
      "2027-01-03T10:00:00Z",
    );

    const sectionOf = (html: string, id: string) => {
      const start = html.indexOf(`id="${id}"`);
      return html.slice(start, html.indexOf("</section>", start));
    };

    const filtered = await fetchAdminPage(
      state,
      "/admin/reports/work/?state=accepted&deadline=overdue",
      session,
    );
    expect(filtered.status, filtered.html.slice(0, 500)).toBe(200);
    const overdueOrders = sectionOf(filtered.html, "overdue-orders");
    expect(overdueOrders).toContain("filter-accepted-overdue-110905");
    expect(overdueOrders).not.toContain("filter-accepted-future-110905");
    expect(overdueOrders).not.toContain("filter-accepted-none-110905");
    expect(overdueOrders).not.toContain("filter-review-overdue-110905");
    expect(sectionOf(filtered.html, "unfulfilled-orders")).not.toContain(
      "filter-accepted-future-110905",
    );
    expect(sectionOf(filtered.html, "overdue-revisions")).not.toContain(
      "filter-rev-overdue-110905",
    );

    const revisionFilter = await fetchAdminPage(
      state,
      "/admin/reports/work/?state=confirmed&deadline=overdue",
      session,
    );
    expect(revisionFilter.status).toBe(200);
    const overdueRevisions = sectionOf(
      revisionFilter.html,
      "overdue-revisions",
    );
    expect(overdueRevisions).toContain("filter-rev-overdue-110905");
    expect(overdueRevisions).not.toContain("filter-rev-upcoming-110905");
    expect(overdueRevisions).not.toContain("filter-rev-awaiting-110905");

    const noneFilter = await fetchAdminPage(
      state,
      "/admin/reports/work/?deadline=none",
      session,
    );
    expect(noneFilter.status).toBe(200);
    const unfulfilled = sectionOf(noneFilter.html, "unfulfilled-orders");
    expect(unfulfilled).toContain("filter-accepted-none-110905");
    expect(unfulfilled).not.toContain("filter-accepted-future-110905");

    const invalid = await fetchAdminPage(
      state,
      "/admin/reports/work/?deadline=not-a-filter",
      session,
    );
    expect(invalid.status).toBe(400);

    const indexes = await client.query(
      `SELECT tablename, indexdef FROM pg_indexes
       WHERE tablename IN ('orders_order', 'revisions_revision')`,
    );
    const orderIndex = indexes.rows.find(
      (row) =>
        row.tablename === "orders_order" &&
        row.indexdef.includes("(state, due_at)"),
    );
    expect(orderIndex, JSON.stringify(indexes.rows)).toBeTruthy();
    const revisionIndex = indexes.rows.find(
      (row) =>
        row.tablename === "revisions_revision" &&
        row.indexdef.includes("(status, due_at)"),
    );
    expect(revisionIndex, JSON.stringify(indexes.rows)).toBeTruthy();
  } finally {
    if (revisionIds.length > 0) {
      await client
        .query("DELETE FROM revisions_revision WHERE id = ANY($1)", [
          revisionIds,
        ])
        .catch(() => {});
    }
    if (orderIds.length > 0) {
      await client
        .query("DELETE FROM orders_order WHERE id = ANY($1)", [orderIds])
        .catch(() => {});
    }
    if (customerId !== undefined) {
      await client
        .query("DELETE FROM access_customer WHERE id = $1", [customerId])
        .catch(() => {});
    }
    await client.end();
    await setClock(null);
  }
}, 30_000);
