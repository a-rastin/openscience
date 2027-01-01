import pg from "pg";
import { expect, test } from "vitest";
import {
  createManagerSession,
  fetchAdminPage,
} from "../harness/admin";
import { readHarnessState } from "../harness/state";

test("Unfulfilled Orders, overdue Orders and overdue Revisions follow deadlines around the controlled clock", async () => {
  const state = readHarnessState();
  const setClock = (now: unknown) =>
    fetch(`${state.telegramApiBaseUrl}/__control/clock`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ now }),
    });
  expect((await setClock("2027-01-05T09:59:59Z")).status).toBe(200);
  const session = await createManagerSession("deadline-manager-110904");
  const client = new pg.Client({ ...state.database });
  await client.connect();
  let customerId: number | undefined;
  const orderIds: number[] = [];
  const revisionIds: number[] = [];
  try {
    customerId = (
      await client.query(
        `INSERT INTO access_customer (telegram_id, display_name)
         VALUES (110904, 'Deadline Customer 110904')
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
      revisionStatus: string,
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
          [orderId, reference, revisionStatus, dueAt, `Text ${reference}`],
        )
      ).rows[0].id as number;
      revisionIds.push(id);
      return id;
    };

    await insertOrder("deadline-review-110904", "awaiting_review", null);
    await insertOrder(
      "deadline-boundary-110904",
      "accepted",
      "2027-01-05T10:00:00Z",
    );
    await insertOrder(
      "deadline-overdue-110904",
      "accepted",
      "2027-01-03T10:00:00Z",
    );
    await insertOrder(
      "deadline-declined-110904",
      "declined",
      "2027-01-02T10:00:00Z",
    );
    const deliveredOrderId = await insertOrder(
      "deadline-delivered-110904",
      "delivered",
      "2027-01-02T10:00:00Z",
    );
    const revisionOrderId = await insertOrder(
      "deadline-revision-order-110904",
      "delivered",
      null,
    );
    const deliveredRevisionOrderId = await insertOrder(
      "deadline-delivered-revision-order-110904",
      "delivered",
      null,
    );
    await insertRevision(
      deliveredOrderId,
      "deadline-rev-boundary-110904",
      "confirmed",
      "2027-01-05T10:00:00Z",
    );
    await insertRevision(
      revisionOrderId,
      "deadline-rev-overdue-110904",
      "confirmed",
      "2027-01-04T10:00:00Z",
    );
    await insertRevision(
      deliveredRevisionOrderId,
      "deadline-rev-delivered-110904",
      "delivered",
      "2027-01-02T10:00:00Z",
    );

    const readSections = async (now: string) => {
      expect((await setClock(now)).status).toBe(200);
      const page = await fetchAdminPage(
        state,
        "/admin/reports/work/",
        session,
      );
      expect(page.status, page.html.slice(0, 500)).toBe(200);
      const section = (id: string) => {
        const start = page.html.indexOf(`id="${id}"`);
        return page.html.slice(
          start,
          page.html.indexOf("</section>", start),
        );
      };
      return {
        unfulfilled: section("unfulfilled-orders"),
        overdueOrders: section("overdue-orders"),
        overdueRevisions: section("overdue-revisions"),
      };
    };

    let sections = await readSections("2027-01-05T09:59:59Z");
    expect(sections.unfulfilled).toContain("deadline-review-110904");
    expect(sections.unfulfilled).toContain("deadline-boundary-110904");
    expect(sections.unfulfilled).not.toContain("deadline-overdue-110904");
    expect(sections.unfulfilled).not.toContain("deadline-declined-110904");
    expect(sections.unfulfilled).not.toContain("deadline-delivered-110904");
    expect(sections.overdueOrders).toContain("deadline-overdue-110904");
    expect(sections.overdueOrders).not.toContain("deadline-boundary-110904");
    expect(sections.overdueOrders).not.toContain("deadline-declined-110904");
    expect(sections.overdueOrders).not.toContain("deadline-delivered-110904");
    expect(sections.overdueRevisions).toContain("deadline-rev-overdue-110904");
    expect(sections.overdueRevisions).not.toContain(
      "deadline-rev-boundary-110904",
    );
    expect(sections.overdueRevisions).not.toContain(
      "deadline-rev-delivered-110904",
    );

    sections = await readSections("2027-01-05T10:00:00Z");
    expect(sections.unfulfilled).toContain("deadline-boundary-110904");
    expect(sections.overdueOrders).not.toContain("deadline-boundary-110904");
    expect(sections.overdueRevisions).not.toContain(
      "deadline-rev-boundary-110904",
    );

    sections = await readSections("2027-01-05T10:00:01Z");
    expect(sections.unfulfilled).not.toContain("deadline-boundary-110904");
    expect(sections.overdueOrders).toContain("deadline-boundary-110904");
    expect(sections.overdueOrders).toContain(
      "\u06f1\u06f4\u06f0\u06f5/\u06f1\u06f0/\u06f1\u06f5 \u06f1\u06f3:\u06f3\u06f0",
    );
    expect(sections.overdueRevisions).toContain(
      "deadline-rev-boundary-110904",
    );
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
