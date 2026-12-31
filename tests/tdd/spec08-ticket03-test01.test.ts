import pg from "pg";
import { expect, test } from "vitest";
import {
  createManagerSession,
  fetchAdminPage,
  postAdminForm,
} from "../harness/admin";
import { readHarnessState } from "../harness/state";
import { seedReviewOrder } from "./spec08-ticket01-fixtures";

test("A Manager accepts a reviewed Rush Order with a deadline 72 hours later shown in Tehran Solar Hijri time", async () => {
  const state = readHarnessState();
  const setClock = (now: unknown) =>
    fetch(`${state.telegramApiBaseUrl}/__control/clock`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ now }),
    });
  expect((await setClock("2026-01-01T10:00:00Z")).status).toBe(200);

  const client = new pg.Client({
    ...state.database,
    database: state.database.name,
  });
  await client.connect();
  let originalRushDays: number | undefined;
  try {
    const rates = await client.query(
      `SELECT r.id::int AS id, r.rush_days
       FROM catalog_rate r
       JOIN catalog_offering o ON o.id = r.offering_id
       WHERE o.key = 'thesis_proposal'
       ORDER BY r.id LIMIT 1`,
    );
    originalRushDays = rates.rows[0].rush_days;
    await client.query(
      "UPDATE catalog_rate SET rush_days = 5 WHERE offering_id = (SELECT id FROM catalog_offering WHERE key = 'thesis_proposal')",
    );

    const order = await seedReviewOrder(client, state, "980701", "accept", 100);
    const payment = (await order.checkout())!;
    await payment.settle();

    expect((await setClock("2026-01-03T10:00:00Z")).status).toBe(200);
    await client.query(
      "UPDATE catalog_rate SET rush_days = 6 WHERE offering_id = (SELECT id FROM catalog_offering WHERE key = 'thesis_proposal')",
    );

    const session = await createManagerSession("accept-order-manager-980701");
    const changePath = `/admin/orders/order/${order.orderId}/change/`;
    const change = await fetchAdminPage(state, changePath, session);
    expect(change.status).toBe(200);
    const acceptPath = `/admin/orders/order/${order.orderId}/accept/`;
    expect(change.html).toContain(acceptPath);

    const page = await fetchAdminPage(state, acceptPath, session);
    expect(page.status).toBe(200);
    for (const field of ["expected_version", "correlation_key", "version", "retry_key"]) {
      expect(page.html).toContain(`name="${field}"`);
    }

    const accepted = await postAdminForm(state, acceptPath, session, page, {
      expected_version: "1",
      correlation_key: "accept-key-980701",
    });
    expect(accepted.status, accepted.html.slice(0, 500)).toBe(302);

    const stored = await client.query(
      `SELECT state, version, accepted_at, due_at
       FROM orders_order WHERE id = $1`,
      [order.orderId],
    );
    expect(stored.rows[0].state).toBe("accepted");
    expect(stored.rows[0].version).toBe(2);
    expect(stored.rows[0].accepted_at.toISOString()).toBe(
      "2026-01-03T10:00:00.000Z",
    );
    expect(stored.rows[0].due_at.toISOString()).toBe("2026-01-06T10:00:00.000Z");
    expect(
      stored.rows[0].due_at.getTime() - stored.rows[0].accepted_at.getTime(),
    ).toBe(72 * 60 * 60 * 1000);

    const audit = await client.query(
      `SELECT u.username, a.target_type, a.target_id, a.operation,
              a.correlation_key, a.before, a.after
       FROM audit_manageraction a
       JOIN auth_user u ON u.id = a.manager_id
       WHERE a.correlation_key = $1`,
      ["accept-key-980701"],
    );
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0]).toMatchObject({
      username: "accept-order-manager-980701",
      target_type: "order",
      target_id: String(order.orderId),
      operation: "accept_order",
      correlation_key: "accept-key-980701",
    });
    expect(JSON.stringify(audit.rows[0])).not.toContain(payment.payload);
    expect(JSON.stringify(audit.rows[0])).not.toContain("charge-accept");

    const deadline = "۱۴۰۴/۱۰/۱۶ ۱۳:۳۰";
    const managerDetail = await fetchAdminPage(state, changePath, session);
    expect(managerDetail.status).toBe(200);
    expect(managerDetail.html).toContain(deadline);

    const detail = await order.update({
      kind: "callback",
      text: `order:${order.reference}`,
    });
    expect(detail.status).toBe(200);
    expect(detail.body.message).toContain("وضعیت: پذیرفته‌شده");
    expect(detail.body.message).toContain(`مهلت تحویل: ${deadline}`);

    const history = await order.update({
      kind: "callback",
      text: "view:order_history",
    });
    expect(history.status).toBe(200);
    expect(history.body.message).toContain("پذیرفته‌شده");
    expect(history.body.message).toContain(`مهلت تحویل: ${deadline}`);

    const edit = await order.update({
      kind: "callback",
      text: `edit_title:${order.reference}:2`,
      title: "عنوان دیر ۹۸۰۷۰۱",
      retry_key: "late-title-edit-980701",
    });
    expect(edit.status).toBe(409);
    expect(edit.body.reason).toBe("title_locked");

    const list = await fetchAdminPage(state, "/admin/orders/order/", session);
    expect(list.status).toBe(200);
    expect(list.html).not.toContain(order.reference);

    await client.query(
      "UPDATE catalog_rate SET rush_days = 4 WHERE offering_id = (SELECT id FROM catalog_offering WHERE key = 'thesis_proposal')",
    );
    const afterCatalog = await client.query(
      "SELECT due_at FROM orders_order WHERE id = $1",
      [order.orderId],
    );
    expect(afterCatalog.rows[0].due_at.toISOString()).toBe(
      "2026-01-06T10:00:00.000Z",
    );
    const detailAfter = await order.update({
      kind: "callback",
      text: `order:${order.reference}`,
    });
    expect(detailAfter.body.message).toContain(`مهلت تحویل: ${deadline}`);
  } finally {
    if (originalRushDays !== undefined) {
      await client.query(
        "UPDATE catalog_rate SET rush_days = $1 WHERE offering_id = (SELECT id FROM catalog_offering WHERE key = 'thesis_proposal')",
        [originalRushDays],
      );
    }
    await client.end();
    await setClock(null);
  }
}, 30_000);
