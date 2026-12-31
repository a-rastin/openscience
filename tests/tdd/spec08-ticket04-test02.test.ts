import pg from "pg";
import { expect, test } from "vitest";
import {
  createManagerSession,
  fetchAdminPage,
  postAdminForm,
} from "../harness/admin";
import { readHarnessState } from "../harness/state";
import { seedReviewOrder } from "./spec08-ticket01-fixtures";

test("Decline requires a Manager, rejects unpaid and accepted Orders, and returns the latest review version without opening a refund", async () => {
  const state = readHarnessState();
  const client = new pg.Client({
    ...state.database,
    database: state.database.name,
  });
  await client.connect();
  try {
    const session = await createManagerSession("decline-guards-manager-981201");
    const staff = await createManagerSession("decline-guards-staff-981201");
    await client.query(
      "UPDATE auth_user SET is_superuser = FALSE WHERE username = $1",
      ["decline-guards-staff-981201"],
    );

    const refundWorkCount = async (reference: string) =>
      (
        await client.query(
          `SELECT count(*)::int AS count FROM outbox_outboxwork
           WHERE work_type = 'refund' AND payload->>'order_reference' = $1`,
          [reference],
        )
      ).rows[0].count as number;

    const unpaid = await seedReviewOrder(
      client,
      state,
      "981211",
      "decline-unpaid",
      0,
    );
    const unpaidPath = `/admin/orders/order/${unpaid.orderId}/decline/`;
    expect((await fetchAdminPage(state, unpaidPath)).status).toBe(302);
    expect((await fetchAdminPage(state, unpaidPath, staff)).status).toBe(403);
    const unpaidPage = await fetchAdminPage(state, unpaidPath, session);
    expect(unpaidPage.status).toBe(200);
    const rejectedUnpaid = await postAdminForm(
      state,
      unpaidPath,
      session,
      unpaidPage,
      { expected_version: "1", correlation_key: "decline-unpaid-981211" },
    );
    expect(rejectedUnpaid.status).toBe(409);
    expect(rejectedUnpaid.html).toContain("Latest state is awaiting_deposit");

    const unpaidReview = await seedReviewOrder(
      client,
      state,
      "981212",
      "decline-review-unpaid",
      0,
    );
    await client.query(
      "UPDATE orders_order SET state = 'awaiting_review' WHERE id = $1",
      [unpaidReview.orderId],
    );
    const unpaidReviewPath = `/admin/orders/order/${unpaidReview.orderId}/decline/`;
    const unpaidReviewPage = await fetchAdminPage(
      state,
      unpaidReviewPath,
      session,
    );
    const rejectedUnpaidReview = await postAdminForm(
      state,
      unpaidReviewPath,
      session,
      unpaidReviewPage,
      {
        expected_version: "1",
        correlation_key: "decline-review-unpaid-981212",
      },
    );
    expect(rejectedUnpaidReview.status).toBe(409);
    expect(rejectedUnpaidReview.html).toContain("no settled Deposit");

    const unpaidRows = await client.query(
      `SELECT state, version FROM orders_order
       WHERE id = ANY($1::bigint[]) ORDER BY id`,
      [[unpaid.orderId, unpaidReview.orderId]],
    );
    expect(unpaidRows.rows).toEqual([
      { state: "awaiting_deposit", version: 1 },
      { state: "awaiting_review", version: 1 },
    ]);
    const rejectedAudit = await client.query(
      `SELECT count(*)::int AS count FROM audit_manageraction
       WHERE correlation_key IN ($1, $2)`,
      ["decline-unpaid-981211", "decline-review-unpaid-981212"],
    );
    expect(rejectedAudit.rows).toEqual([{ count: 0 }]);
    expect(await refundWorkCount(unpaid.reference)).toBe(0);
    expect(await refundWorkCount(unpaidReview.reference)).toBe(0);

    const stale = await seedReviewOrder(
      client,
      state,
      "981213",
      "decline-stale",
      425,
    );
    await stale.checkout();
    const edited = await stale.update({
      kind: "callback",
      text: `edit_title:${stale.reference}:1`,
      title: "عنوان تازه برای بررسی ۹۸۱۲۱۳",
      retry_key: "decline-stale-title-981213",
    });
    expect(edited.status).toBe(200);
    expect(edited.body.order.version).toBe(2);

    const stalePath = `/admin/orders/order/${stale.orderId}/decline/`;
    const stalePage = await fetchAdminPage(state, stalePath, session);
    expect(stalePage.status).toBe(200);
    const staleResult = await postAdminForm(
      state,
      stalePath,
      session,
      stalePage,
      {
        expected_version: "1",
        correlation_key: "decline-stale-key-981213",
      },
    );
    expect(staleResult.status).toBe(409);
    expect(staleResult.html).toContain("Latest version is 2");
    expect(staleResult.html).toContain('name="expected_version" value="2"');
    expect(staleResult.html).toContain("عنوان تازه برای بررسی ۹۸۱۲۱۳");

    const staleStored = await client.query(
      `SELECT state, version FROM orders_order WHERE id = $1`,
      [stale.orderId],
    );
    expect(staleStored.rows).toEqual([
      { state: "awaiting_review", version: 2 },
    ]);
    const staleAudit = await client.query(
      `SELECT count(*)::int AS count FROM audit_manageraction
       WHERE correlation_key = $1`,
      ["decline-stale-key-981213"],
    );
    expect(staleAudit.rows).toEqual([{ count: 0 }]);
    expect(await refundWorkCount(stale.reference)).toBe(0);

    const freshPage = await fetchAdminPage(state, stalePath, session);
    const fresh = await postAdminForm(state, stalePath, session, freshPage, {
      expected_version: "2",
      correlation_key: "decline-fresh-key-981213",
    });
    expect(fresh.status).toBe(302);
    const freshStored = await client.query(
      `SELECT state, version FROM orders_order WHERE id = $1`,
      [stale.orderId],
    );
    expect(freshStored.rows).toEqual([{ state: "declined", version: 3 }]);
    expect(await refundWorkCount(stale.reference)).toBe(1);

    const accepted = await seedReviewOrder(
      client,
      state,
      "981214",
      "decline-accepted",
      425,
    );
    await accepted.checkout();
    const acceptPath = `/admin/orders/order/${accepted.orderId}/accept/`;
    const acceptPage = await fetchAdminPage(state, acceptPath, session);
    const acceptedResult = await postAdminForm(
      state,
      acceptPath,
      session,
      acceptPage,
      {
        expected_version: "1",
        correlation_key: "decline-accept-first-981214",
      },
    );
    expect(acceptedResult.status).toBe(302);

    const acceptedDeclinePath = `/admin/orders/order/${accepted.orderId}/decline/`;
    const acceptedDeclinePage = await fetchAdminPage(
      state,
      acceptedDeclinePath,
      session,
    );
    const rejectedAccepted = await postAdminForm(
      state,
      acceptedDeclinePath,
      session,
      acceptedDeclinePage,
      {
        expected_version: "2",
        correlation_key: "decline-after-accept-981214",
      },
    );
    expect(rejectedAccepted.status).toBe(409);
    expect(rejectedAccepted.html).toContain("Latest state is accepted");
    expect(rejectedAccepted.html).toContain("Latest version is 2");
    const acceptedStored = await client.query(
      `SELECT state, version, due_at IS NOT NULL AS has_due
       FROM orders_order WHERE id = $1`,
      [accepted.orderId],
    );
    expect(acceptedStored.rows).toEqual([
      { state: "accepted", version: 2, has_due: true },
    ]);
    const afterAcceptAudit = await client.query(
      `SELECT operation FROM audit_manageraction
       WHERE target_id = $1 ORDER BY id`,
      [String(accepted.orderId)],
    );
    expect(afterAcceptAudit.rows).toEqual([{ operation: "accept_order" }]);
    expect(await refundWorkCount(accepted.reference)).toBe(0);
  } finally {
    await client.end();
  }
}, 30_000);
