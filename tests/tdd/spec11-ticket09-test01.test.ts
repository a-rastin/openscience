import pg from "pg";
import { expect, test } from "vitest";
import {
  createManagerSession,
  fetchAdminPage,
} from "../harness/admin";
import { readHarnessState } from "../harness/state";

test("Overdue Revision links to its exact Revision version with a Tehran Solar Hijri deadline", async () => {
  const state = readHarnessState();
  const setClock = (now: unknown) =>
    fetch(`${state.telegramApiBaseUrl}/__control/clock`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ now }),
    });
  expect((await setClock("2027-01-06T10:00:00Z")).status).toBe(200);
  const session = await createManagerSession("worklist-manager-110901");
  const client = new pg.Client({ ...state.database });
  await client.connect();
  let customerId: number | undefined;
  const orderIds: number[] = [];
  const revisionIds: number[] = [];
  try {
    customerId = (
      await client.query(
        `INSERT INTO access_customer (telegram_id, display_name)
         VALUES (110901, 'Worklist Customer 110901')
         RETURNING id::int AS id`,
      )
    ).rows[0].id as number;
    const insertOrder = async (reference: string) => {
      const id = (
        await client.query(
          `INSERT INTO orders_order
             (customer_id, reference, title, researcher_name, state, offering,
              intake_completed, version)
           VALUES ($1, $2, $3, 'Researcher', 'delivered', 'paper', TRUE, 2)
           RETURNING id::int AS id`,
          [customerId, reference, `Title ${reference}`],
        )
      ).rows[0].id as number;
      orderIds.push(id);
      return id;
    };
    const orderId = await insertOrder("worklist-order-110901");
    const futureOrderId = await insertOrder("worklist-future-order-110901");
    const insertRevision = async (
      targetOrderId: number,
      reference: string,
      revisionStatus: string,
      version: number,
      dueAt: string | null,
    ) => {
      const id = (
        await client.query(
          `INSERT INTO revisions_revision
             (order_id, reference, fee, status, fee_settled_at, version,
              submitted_at, confirmed_at, due_at, eligibility, request_text)
           VALUES ($1, $2, 350, $3, '2026-12-31T10:00:00Z', $4,
                   '2026-12-31T09:00:00Z', $5, $6, 'paid', $7)
           RETURNING id::int AS id`,
          [
            targetOrderId,
            reference,
            revisionStatus,
            version,
            dueAt === null ? null : "2026-12-31T10:00:00Z",
            dueAt,
            `Revision text ${reference}`,
          ],
        )
      ).rows[0].id as number;
      revisionIds.push(id);
      if (version > 1) {
        await client.query(
          `INSERT INTO revisions_revisionversion
             (revision_id, version, request_text, document_reference,
              submitted_at, created_at)
           VALUES ($1, 1, 'Earlier text', '', '2026-12-31T09:00:00Z', NOW())`,
          [id],
        );
      }
      await client.query(
        `INSERT INTO revisions_revisionversion
           (revision_id, version, request_text, document_reference,
            submitted_at, created_at)
         VALUES ($1, $2, $3, '', '2026-12-31T09:30:00Z', NOW())`,
        [id, version, `Revision text ${reference}`],
      );
      return id;
    };
    await insertRevision(
      orderId,
      "rev-delivered-110901",
      "delivered",
      1,
      "2027-01-03T10:00:00Z",
    );
    const overdueRevisionId = await insertRevision(
      orderId,
      "rev-overdue-110901",
      "confirmed",
      2,
      "2027-01-05T10:00:00Z",
    );
    await insertRevision(
      futureOrderId,
      "rev-future-110901",
      "confirmed",
      1,
      "2027-01-07T10:00:00Z",
    );

    const page = await fetchAdminPage(state, "/admin/reports/work/", session);
    expect(page.status, page.html.slice(0, 500)).toBe(200);
    const section = page.html.slice(
      page.html.indexOf('id="overdue-revisions"'),
      page.html.indexOf("</section>", page.html.indexOf('id="overdue-revisions"')),
    );
    expect(section).toContain("rev-overdue-110901");
    expect(section).toContain("Version 2");
    expect(section).toContain("worklist-order-110901");
    expect(section).toContain("\u06f1\u06f4\u06f0\u06f5/\u06f1\u06f0/\u06f1\u06f5 \u06f1\u06f3:\u06f3\u06f0");
    expect(section).toContain(
      `/admin/revisions/revision/${overdueRevisionId}/change/#revision-version-2`,
    );
    expect(section).not.toContain("rev-delivered-110901");
    expect(section).not.toContain("rev-future-110901");
  } finally {
    if (revisionIds.length > 0) {
      await client
        .query("DELETE FROM revisions_revisionversion WHERE revision_id = ANY($1)", [
          revisionIds,
        ])
        .catch(() => {});
      await client
        .query("DELETE FROM revisions_revision WHERE id = ANY($1)", [revisionIds])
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
