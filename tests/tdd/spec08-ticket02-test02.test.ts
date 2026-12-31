import pg from "pg";
import { expect, test } from "vitest";
import { createManagerSession, fetchAdminPage } from "../harness/admin";
import { readHarnessState } from "../harness/state";
import { seedReviewOrder } from "./spec08-ticket01-fixtures";

test("Title edits while awaiting Deposit and review keep the Rush Quote, funding and both Customer and Manager views current", async () => {
  const state = readHarnessState();
  const client = new pg.Client({ ...state.database, database: state.database.name });
  await client.connect();
  try {
    const order = await seedReviewOrder(client, state, "980402", "funding", 100);
    const depositTitle = "عنوان زمان پیش‌پرداخت 980402";
    const reviewTitle = "عنوان زمان بررسی 980402";
    const payment = (await order.checkout())!;
    const fundingBefore = await client.query(
      `SELECT a.amount_due::int, a.credit_applied::int, a.external_amount::int,
              a.status, o.kind, o.amount::int AS obligation_amount, o.status AS obligation_status
       FROM payments_paymentattempt a
       JOIN payments_paymentobligation o ON a.obligation_id = o.id
       WHERE o.quote_id = (SELECT id FROM quotes_quote WHERE order_id = $1)`,
      [order.orderId],
    );
    expect(fundingBefore.rows).toEqual([
      {
        amount_due: 425,
        credit_applied: 100,
        external_amount: 325,
        status: "active",
        kind: "deposit",
        obligation_amount: 425,
        obligation_status: "unpaid",
      },
    ]);

    const depositEdit = await order.update({
      kind: "callback",
      text: `edit_title:${order.reference}:1`,
      title: depositTitle,
      retry_key: "edit-title-deposit-980402",
    });
    expect(depositEdit.status).toBe(200);
    expect(depositEdit.body.order).toMatchObject({
      reference: order.reference,
      title: depositTitle,
      version: 2,
    });
    const fundingAfterEdit = await client.query(
      `SELECT a.amount_due::int, a.credit_applied::int, a.external_amount::int,
              a.status, o.kind, o.amount::int AS obligation_amount, o.status AS obligation_status
       FROM payments_paymentattempt a
       JOIN payments_paymentobligation o ON a.obligation_id = o.id
       WHERE o.quote_id = (SELECT id FROM quotes_quote WHERE order_id = $1)`,
      [order.orderId],
    );
    expect(fundingAfterEdit.rows).toEqual(fundingBefore.rows);

    await payment.settle();

    const reviewEdit = await order.update({
      kind: "callback",
      text: `edit_title:${order.reference}:2`,
      title: reviewTitle,
      retry_key: "edit-title-review-980402",
    });
    expect(reviewEdit.status).toBe(200);
    expect(reviewEdit.body.order).toMatchObject({
      reference: order.reference,
      title: reviewTitle,
      version: 3,
    });

    const detail = await order.update({
      kind: "callback",
      text: `order:${order.reference}`,
    });
    expect(detail.status).toBe(200);
    expect(detail.body.order).toMatchObject({
      reference: order.reference,
      title: reviewTitle,
      version: 3,
    });
    expect(detail.body.message).toContain(reviewTitle);
    expect(detail.body.message).not.toContain(depositTitle);
    expect(detail.body.message).toContain("در انتظار بررسی");

    const history = await order.update({
      kind: "callback",
      text: "view:order_history",
    });
    expect(history.status).toBe(200);
    expect(history.body.message).toContain(reviewTitle);
    expect(history.body.message).toContain("در انتظار بررسی");
    expect(history.body.message).not.toContain(depositTitle);

    const session = await createManagerSession("title-review-manager-980402");
    const managerPath = `/admin/orders/order/${order.orderId}/change/`;
    const managerPage = await fetchAdminPage(state, managerPath, session);
    expect(managerPage.status).toBe(200);
    expect(managerPage.html).toContain(reviewTitle);
    expect(managerPage.html).not.toContain(depositTitle);
    const versionField = managerPage.html.match(
      /<label[^>]*>Version[^<]*<\/label>[\s\S]{0,500}?<div class="readonly[^"]*">\s*([^<]+)/i,
    );
    expect(versionField?.[1].trim()).toBe("3");
    const list = await fetchAdminPage(state, "/admin/orders/order/", session);
    expect(list.status).toBe(200);
    expect(list.html).toContain(reviewTitle);
    expect(list.html).not.toContain(depositTitle);

    const quoteRows = await client.query(
      "SELECT option, total::int, duration FROM quotes_quote WHERE order_id = $1",
      [order.orderId],
    );
    expect(quoteRows.rows).toEqual([
      { option: "rush", total: 850, duration: 3 },
    ]);
    const obligations = await client.query(
      `SELECT o.kind, o.amount::int, o.status
       FROM payments_paymentobligation o
       JOIN quotes_quote q ON o.quote_id = q.id
       WHERE q.order_id = $1 ORDER BY o.kind`,
      [order.orderId],
    );
    expect(obligations.rows).toEqual([
      { kind: "deposit", amount: 425, status: "paid" },
      { kind: "final_payment", amount: 425, status: "unpaid" },
    ]);
    const receipt = await client.query(
      `SELECT r.amount::int, r.credit_applied::int, r.currency, r.purpose
       FROM payments_paymentreceipt r
       JOIN payments_paymentobligation o ON r.obligation_id = o.id
       JOIN quotes_quote q ON o.quote_id = q.id
       WHERE q.order_id = $1`,
      [order.orderId],
    );
    expect(receipt.rows).toEqual([
      { amount: 325, credit_applied: 100, currency: "XTR", purpose: "deposit" },
    ]);
    const attempt = await client.query(
      `SELECT a.amount_due::int, a.credit_applied::int, a.external_amount::int, a.status
       FROM payments_paymentattempt a
       JOIN payments_paymentobligation o ON a.obligation_id = o.id
       JOIN quotes_quote q ON o.quote_id = q.id
       WHERE q.order_id = $1`,
      [order.orderId],
    );
    expect(attempt.rows).toEqual([
      {
        amount_due: 425,
        credit_applied: 100,
        external_amount: 325,
        status: "settled",
      },
    ]);
  } finally {
    await client.end();
  }
}, 30_000);
