import pg from "pg";
import { expect, test } from "vitest";
import {
  createManagerSession,
  fetchAdminPage,
  postAdminForm,
} from "../harness/admin";
import { readHarnessState } from "../harness/state";
import { seedReviewOrder } from "./spec08-ticket01-fixtures";

test("Replaying a decline returns the original decision and a fresh key creates no duplicate work, portions or audit", async () => {
  const state = readHarnessState();
  const client = new pg.Client({
    ...state.database,
    database: state.database.name,
  });
  await client.connect();
  try {
    const order = await seedReviewOrder(
      client,
      state,
      "981401",
      "decline-replay",
      100,
    );
    const payment = (await order.checkout())!;
    await payment.settle();

    const session = await createManagerSession("decline-replay-manager-981401");
    const path = `/admin/orders/order/${order.orderId}/decline/`;
    const page = await fetchAdminPage(state, path, session);
    const fields = {
      expected_version: "1",
      correlation_key: "decline-replay-key-981401",
    };
    const declined = await postAdminForm(state, path, session, page, fields);
    expect(declined.status).toBe(302);

    const snapshot = async () => {
      const orderRow = await client.query(
        `SELECT state, version, accepted_at, due_at
         FROM orders_order WHERE id = $1`,
        [order.orderId],
      );
      const audits = await client.query(
        `SELECT operation, correlation_key, before, after
         FROM audit_manageraction
         WHERE target_id = $1 ORDER BY id`,
        [String(order.orderId)],
      );
      const works = await client.query(
        `SELECT id, work_type, status, effect_key, target_version, payload
         FROM outbox_outboxwork
         WHERE payload->>'order_reference' = $1 ORDER BY id`,
        [order.reference],
      );
      const portions = await client.query(
        `SELECT p.portion_key, p.status, p.amount,
                p.wallet_allocation_id::int AS wallet_allocation_id,
                p.payment_receipt_id::int AS payment_receipt_id
         FROM outbox_refundportion p
         JOIN outbox_outboxwork w ON w.id = p.work_id
         WHERE w.payload->>'order_reference' = $1 ORDER BY p.id`,
        [order.reference],
      );
      return {
        order: orderRow.rows,
        audits: audits.rows,
        works: works.rows,
        portions: portions.rows,
      };
    };

    const original = await snapshot();
    expect(original.order).toEqual([
      {
        state: "declined",
        version: 2,
        accepted_at: null,
        due_at: null,
      },
    ]);
    expect(original.audits).toHaveLength(1);
    expect(original.works).toHaveLength(1);
    expect(original.portions).toHaveLength(2);

    const replay = await postAdminForm(state, path, session, page, fields);
    expect(replay.status).toBe(302);
    expect(await snapshot()).toEqual(original);

    const changedInput = await postAdminForm(state, path, session, page, {
      ...fields,
      expected_version: "2",
    });
    expect(changedInput.status).toBe(409);
    expect(await snapshot()).toEqual(original);

    const freshKey = await postAdminForm(state, path, session, page, {
      expected_version: "2",
      correlation_key: "decline-fresh-key-981401",
    });
    expect(freshKey.status).toBe(409);
    expect(freshKey.html).toContain("Latest state is declined");
    expect(freshKey.html).toContain("Latest version is 2");
    expect(await snapshot()).toEqual(original);
    const audits = await client.query(
      `SELECT operation FROM audit_manageraction
       WHERE target_id = $1`,
      [String(order.orderId)],
    );
    expect(audits.rows).toEqual([{ operation: "decline_order" }]);
  } finally {
    await client.end();
  }
}, 30_000);
