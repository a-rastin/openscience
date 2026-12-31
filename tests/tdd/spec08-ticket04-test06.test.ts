import pg from "pg";
import { expect, test } from "vitest";
import {
  createManagerSession,
  fetchAdminPage,
  postAdminForm,
} from "../harness/admin";
import { readHarnessState } from "../harness/state";
import { seedReviewOrder } from "./spec08-ticket01-fixtures";

test("Racing acceptance and decline on one version commits exactly one decision, audit and its side effect", async () => {
  const state = readHarnessState();
  const client = new pg.Client({
    ...state.database,
    database: state.database.name,
  });
  const lockClient = new pg.Client({
    ...state.database,
    database: state.database.name,
  });
  await client.connect();
  await lockClient.connect();
  try {
    const session = await createManagerSession("decision-race-manager-981501");
    const workCount = async (reference: string) =>
      (
        await client.query(
          `SELECT count(*)::int AS count FROM outbox_outboxwork
           WHERE work_type = 'refund' AND payload->>'order_reference' = $1`,
          [reference],
        )
      ).rows[0].count as number;

    const declineFirst = await seedReviewOrder(
      client,
      state,
      "981511",
      "race-decline-first",
      425,
    );
    await declineFirst.checkout();
    const declinePath = `/admin/orders/order/${declineFirst.orderId}/decline/`;
    const acceptPath = `/admin/orders/order/${declineFirst.orderId}/accept/`;
    const declinePage = await fetchAdminPage(state, declinePath, session);
    const acceptPage = await fetchAdminPage(state, acceptPath, session);
    expect(declinePage.status).toBe(200);
    expect(acceptPage.status).toBe(200);

    await lockClient.query("BEGIN");
    await lockClient.query(
      "SELECT id FROM orders_order WHERE id = $1 FOR UPDATE",
      [declineFirst.orderId],
    );
    const declining = postAdminForm(state, declinePath, session, declinePage, {
      expected_version: "1",
      correlation_key: "race-decline-wins-981511",
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    const acceptingSecond = postAdminForm(
      state,
      acceptPath,
      session,
      acceptPage,
      {
        expected_version: "1",
        correlation_key: "race-accept-loses-981511",
      },
    );
    await new Promise((resolve) => setTimeout(resolve, 300));
    await lockClient.query("ROLLBACK");
    const [declineResult, acceptResult] = await Promise.all([
      declining,
      acceptingSecond,
    ]);
    expect(declineResult.status).toBe(302);
    expect(acceptResult.status).toBe(409);
    expect(acceptResult.html).toContain("State: declined");
    expect(acceptResult.html).toContain("Version: 2");

    const afterDecline = await client.query(
      `SELECT state, version, accepted_at, due_at
       FROM orders_order WHERE id = $1`,
      [declineFirst.orderId],
    );
    expect(afterDecline.rows).toEqual([
      {
        state: "declined",
        version: 2,
        accepted_at: null,
        due_at: null,
      },
    ]);
    const declineAudit = await client.query(
      `SELECT operation FROM audit_manageraction
       WHERE target_id = $1 ORDER BY id`,
      [String(declineFirst.orderId)],
    );
    expect(declineAudit.rows).toEqual([{ operation: "decline_order" }]);
    expect(await workCount(declineFirst.reference)).toBe(1);

    const acceptFirst = await seedReviewOrder(
      client,
      state,
      "981512",
      "race-accept-first",
      425,
    );
    await acceptFirst.checkout();
    const acceptFirstPath = `/admin/orders/order/${acceptFirst.orderId}/accept/`;
    const declineSecondPath = `/admin/orders/order/${acceptFirst.orderId}/decline/`;
    const acceptFirstPage = await fetchAdminPage(
      state,
      acceptFirstPath,
      session,
    );
    const declineSecondPage = await fetchAdminPage(
      state,
      declineSecondPath,
      session,
    );
    expect(acceptFirstPage.status).toBe(200);
    expect(declineSecondPage.status).toBe(200);

    await lockClient.query("BEGIN");
    await lockClient.query(
      "SELECT id FROM orders_order WHERE id = $1 FOR UPDATE",
      [acceptFirst.orderId],
    );
    const accepted = postAdminForm(
      state,
      acceptFirstPath,
      session,
      acceptFirstPage,
      {
        expected_version: "1",
        correlation_key: "race-accept-wins-981512",
      },
    );
    await new Promise((resolve) => setTimeout(resolve, 300));
    const decliningSecond = postAdminForm(
      state,
      declineSecondPath,
      session,
      declineSecondPage,
      {
        expected_version: "1",
        correlation_key: "race-decline-loses-981512",
      },
    );
    await new Promise((resolve) => setTimeout(resolve, 300));
    await lockClient.query("ROLLBACK");
    const [acceptWinsResult, declineLosesResult] = await Promise.all([
      accepted,
      decliningSecond,
    ]);
    expect(acceptWinsResult.status).toBe(302);
    expect(declineLosesResult.status).toBe(409);
    expect(declineLosesResult.html).toContain("Latest state is accepted");
    expect(declineLosesResult.html).toContain("Latest version is 2");

    const afterAccept = await client.query(
      `SELECT state, version, accepted_at IS NOT NULL AS has_accepted,
              due_at IS NOT NULL AS has_due
       FROM orders_order WHERE id = $1`,
      [acceptFirst.orderId],
    );
    expect(afterAccept.rows).toEqual([
      {
        state: "accepted",
        version: 2,
        has_accepted: true,
        has_due: true,
      },
    ]);
    const acceptAudit = await client.query(
      `SELECT operation FROM audit_manageraction
       WHERE target_id = $1 ORDER BY id`,
      [String(acceptFirst.orderId)],
    );
    expect(acceptAudit.rows).toEqual([{ operation: "accept_order" }]);
    expect(await workCount(acceptFirst.reference)).toBe(0);
  } finally {
    await lockClient.end().catch(() => {});
    await client.end();
  }
}, 30_000);
