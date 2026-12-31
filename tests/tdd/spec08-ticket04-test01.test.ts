import pg from "pg";
import { expect, test } from "vitest";
import {
  createManagerSession,
  fetchAdminPage,
  postAdminForm,
} from "../harness/admin";
import { readHarnessState } from "../harness/state";
import { seedReviewOrder } from "./spec08-ticket01-fixtures";

test("A Manager declines a settled Order from the dashboard and the Customer sees a declined Order with a pending refund", async () => {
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
      "981101",
      "decline-core",
      100,
    );
    const payment = (await order.checkout())!;
    await payment.settle();

    const before = await client.query(
      `SELECT q.option, q.total, q.duration,
              o.kind AS obligation_kind, o.amount, o.status,
              r.amount AS receipt_amount, r.credit_applied,
              r.telegram_payment_charge_id
       FROM orders_order ord
       JOIN quotes_quote q ON q.order_id = ord.id
       JOIN payments_paymentobligation o ON o.quote_id = q.id
       JOIN payments_paymentreceipt r ON r.obligation_id = o.id
       WHERE ord.id = $1 AND o.kind = 'deposit'`,
      [order.orderId],
    );
    expect(before.rows).toHaveLength(1);
    const attemptCount = async () =>
      (
        await client.query(
          "SELECT count(*)::int AS count FROM payments_paymentattempt WHERE customer_id = $1",
          [order.customerId],
        )
      ).rows[0].count as number;
    const attemptsBefore = await attemptCount();

    const session = await createManagerSession("decline-order-manager-981101");
    const changePath = `/admin/orders/order/${order.orderId}/change/`;
    const change = await fetchAdminPage(state, changePath, session);
    expect(change.status).toBe(200);
    const declinePath = `/admin/orders/order/${order.orderId}/decline/`;
    expect(change.html).toContain(declinePath);

    const page = await fetchAdminPage(state, declinePath, session);
    expect(page.status).toBe(200);
    for (const field of ["expected_version", "correlation_key", "version", "retry_key"]) {
      expect(page.html).toContain(`name="${field}"`);
    }

    const declined = await postAdminForm(state, declinePath, session, page, {
      expected_version: "1",
      correlation_key: "decline-key-981101",
    });
    expect(declined.status, declined.html.slice(0, 500)).toBe(302);

    const stored = await client.query(
      `SELECT state, version, accepted_at, due_at
       FROM orders_order WHERE id = $1`,
      [order.orderId],
    );
    expect(stored.rows).toEqual([
      {
        state: "declined",
        version: 2,
        accepted_at: null,
        due_at: null,
      },
    ]);

    const audit = await client.query(
      `SELECT u.username, a.target_type, a.target_id, a.operation,
              a.correlation_key, a.before, a.after
       FROM audit_manageraction a
       JOIN auth_user u ON u.id = a.manager_id
       WHERE a.correlation_key = $1`,
      ["decline-key-981101"],
    );
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0]).toMatchObject({
      username: "decline-order-manager-981101",
      target_type: "order",
      target_id: String(order.orderId),
      operation: "decline_order",
      correlation_key: "decline-key-981101",
      before: { state: "awaiting_review", version: 1 },
      after: { state: "declined", version: 2 },
    });
    expect(JSON.stringify(audit.rows[0])).not.toContain(payment.payload);
    expect(JSON.stringify(audit.rows[0])).not.toContain("charge-decline-core");

    const work = await client.query(
      `SELECT id, work_type, status, target_version, effect_key, payload
       FROM outbox_outboxwork
       WHERE payload->>'order_reference' = $1`,
      [order.reference],
    );
    expect(work.rows).toHaveLength(1);
    expect(work.rows[0]).toMatchObject({
      work_type: "refund",
      status: "pending",
      target_version: 2,
      effect_key: `refund:${order.reference}:v2`,
    });
    expect(work.rows[0].payload).toMatchObject({
      order_reference: order.reference,
      telegram_id: Number("981101"),
    });

    const after = await client.query(
      `SELECT q.option, q.total, q.duration,
              o.kind AS obligation_kind, o.amount, o.status,
              r.amount AS receipt_amount, r.credit_applied,
              r.telegram_payment_charge_id
       FROM orders_order ord
       JOIN quotes_quote q ON q.order_id = ord.id
       JOIN payments_paymentobligation o ON o.quote_id = q.id
       JOIN payments_paymentreceipt r ON r.obligation_id = o.id
       WHERE ord.id = $1 AND o.kind = 'deposit'`,
      [order.orderId],
    );
    expect(after.rows).toEqual(before.rows);

    const list = await fetchAdminPage(state, "/admin/orders/order/", session);
    expect(list.status).toBe(200);
    expect(list.html).not.toContain(order.reference);

    const detail = await order.update({
      kind: "callback",
      text: `order:${order.reference}`,
    });
    expect(detail.status).toBe(200);
    expect(detail.body.message).toContain("وضعیت: ردشده");
    expect(detail.body.message).toContain("بازپرداخت: در انتظار");
    expect(JSON.stringify(detail.body)).not.toContain("edit_title");

    const history = await order.update({
      kind: "callback",
      text: "view:order_history",
    });
    expect(history.status).toBe(200);
    expect(history.body.message).toContain("ردشده");
    expect(history.body.message).toContain("بازپرداخت: در انتظار");

    const edit = await order.update({
      kind: "callback",
      text: `edit_title:${order.reference}:2`,
      title: "عنوان پس از رد ۹۸۱۱۰۱",
      retry_key: "decline-title-locked-981101",
    });
    expect(edit.status).toBe(409);
    expect(edit.body.reason).toBe("title_locked");

    const finalPayment = await order.update({
      kind: "callback",
      text: `pay:final_payment:${order.reference}`,
    });
    expect(finalPayment.status).toBe(409);
    expect(finalPayment.body.reason).toBe("checkout_unavailable");
    expect(await attemptCount()).toBe(attemptsBefore);
  } finally {
    await client.end();
  }
}, 30_000);
