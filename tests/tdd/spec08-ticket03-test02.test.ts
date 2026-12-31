import pg from "pg";
import { expect, test } from "vitest";
import {
  createManagerSession,
  fetchAdminPage,
  postAdminForm,
} from "../harness/admin";
import { readHarnessState } from "../harness/state";
import { seedReviewOrder } from "./spec08-ticket01-fixtures";

test("Order acceptance requires a Manager, rejects unpaid Orders and returns the latest version for stale reviews", async () => {
  const state = readHarnessState();
  const client = new pg.Client({
    ...state.database,
    database: state.database.name,
  });
  await client.connect();
  try {
    const session = await createManagerSession("accept-guards-manager-980702");
    const staff = await createManagerSession("accept-guards-staff-980702");
    await client.query(
      "UPDATE auth_user SET is_superuser = FALSE WHERE username = $1",
      ["accept-guards-staff-980702"],
    );

    const unpaid = await seedReviewOrder(client, state, "980711", "unpaid-guard", 0);
    const unpaidPath = `/admin/orders/order/${unpaid.orderId}/accept/`;
    expect((await fetchAdminPage(state, unpaidPath)).status).toBe(302);
    expect((await fetchAdminPage(state, unpaidPath, staff)).status).toBe(403);
    const unpaidPage = await fetchAdminPage(state, unpaidPath, session);
    expect(unpaidPage.status).toBe(200);
    const rejectedUnpaid = await postAdminForm(state, unpaidPath, session, unpaidPage, {
      expected_version: "1",
      correlation_key: "unpaid-guard-980711",
    });
    expect(rejectedUnpaid.status).toBe(409);

    const unpaidReview = await seedReviewOrder(
      client,
      state,
      "980712",
      "unpaid-review-guard",
      0,
    );
    await client.query(
      "UPDATE orders_order SET state = 'awaiting_review' WHERE id = $1",
      [unpaidReview.orderId],
    );
    const unpaidReviewPath = `/admin/orders/order/${unpaidReview.orderId}/accept/`;
    const unpaidReviewPage = await fetchAdminPage(state, unpaidReviewPath, session);
    const rejectedUnpaidReview = await postAdminForm(
      state,
      unpaidReviewPath,
      session,
      unpaidReviewPage,
      { expected_version: "1", correlation_key: "unpaid-review-key-980712" },
    );
    expect(rejectedUnpaidReview.status).toBe(409);
    const unpaidRows = await client.query(
      `SELECT state, version, accepted_at, due_at
       FROM orders_order WHERE id = ANY($1::bigint[]) ORDER BY id`,
      [[unpaid.orderId, unpaidReview.orderId]],
    );
    expect(unpaidRows.rows).toEqual([
      { state: "awaiting_deposit", version: 1, accepted_at: null, due_at: null },
      { state: "awaiting_review", version: 1, accepted_at: null, due_at: null },
    ]);
    const rejectedAudit = await client.query(
      `SELECT count(*)::int AS count FROM audit_manageraction
       WHERE correlation_key IN ($1, $2)`,
      ["unpaid-guard-980711", "unpaid-review-key-980712"],
    );
    expect(rejectedAudit.rows).toEqual([{ count: 0 }]);

    const order = await seedReviewOrder(client, state, "980713", "stale-guard", 425);
    await order.checkout();
    const edited = await order.update({
      kind: "callback",
      text: `edit_title:${order.reference}:1`,
      title: "عنوان تازه برای بررسی ۹۸۰۷۱۳",
      retry_key: "accept-stale-title-980713",
    });
    expect(edited.status).toBe(200);
    expect(edited.body.order.version).toBe(2);

    const acceptPath = `/admin/orders/order/${order.orderId}/accept/`;
    const page = await fetchAdminPage(state, acceptPath, session);
    expect(page.status).toBe(200);
    const stale = await postAdminForm(state, acceptPath, session, page, {
      expected_version: "1",
      correlation_key: "stale-review-key-980713",
    });
    expect(stale.status).toBe(409);
    expect(stale.html).toContain("Latest version is 2");
    expect(stale.html).toContain('name="expected_version" value="2"');
    expect(stale.html).toContain("عنوان تازه برای بررسی ۹۸۰۷۱۳");

    const stored = await client.query(
      `SELECT state, version, accepted_at, due_at
       FROM orders_order WHERE id = $1`,
      [order.orderId],
    );
    expect(stored.rows).toEqual([
      { state: "awaiting_review", version: 2, accepted_at: null, due_at: null },
    ]);
    const audit = await client.query(
      `SELECT count(*)::int AS count FROM audit_manageraction
       WHERE correlation_key = $1`,
      ["stale-review-key-980713"],
    );
    expect(audit.rows).toEqual([{ count: 0 }]);

    const freshPage = await fetchAdminPage(state, acceptPath, session);
    expect(freshPage.status).toBe(200);
    const fresh = await postAdminForm(state, acceptPath, session, freshPage, {
      expected_version: "2",
      correlation_key: "fresh-review-key-980713",
    });
    expect(fresh.status).toBe(302);
    const accepted = await client.query(
      `SELECT state, version FROM orders_order WHERE id = $1`,
      [order.orderId],
    );
    expect(accepted.rows).toEqual([{ state: "accepted", version: 3 }]);
  } finally {
    await client.end();
  }
}, 30_000);
