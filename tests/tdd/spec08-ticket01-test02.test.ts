import pg from "pg";
import { expect, test } from "vitest";
import { createManagerSession, fetchAdminPage, postAdminForm } from "../harness/admin";
import { readHarnessState } from "../harness/state";
import { seedReviewOrder } from "./spec08-ticket01-fixtures";

test("The Manager sees the current Order version, latest answers and selected Quote with its settled funding", async () => {
  const state = readHarnessState();
  const client = new pg.Client({ ...state.database, database: state.database.name });
  await client.connect();
  try {
    const order = await seedReviewOrder(client, state, "980201", "current", 100);
    const payment = (await order.checkout())!;
    await payment.settle();
    const draft = await client.query(
      `INSERT INTO orders_intakedraft
         (customer_id, order_id, reference, offering, current_step, status, created_at, updated_at)
       VALUES ($1, $2, 'review-current-draft', 'thesis_proposal', 'completed', 'completed', now(), now())
       RETURNING id`,
      [order.customerId, order.orderId],
    );
    await client.query(
      `INSERT INTO orders_intakeanswer (draft_id, field, value)
       VALUES ($1, 'title', '"Title current"'), ($1, 'major', '"Applied physics"'),
              ($1, 'instructions', '"Use the latest <notes>"')`,
      [draft.rows[0].id],
    );

    const edited = await order.update({
      kind: "callback", text: `edit_title:${order.reference}:1`,
      title: "Revised proposal title", retry_key: "review-current-title",
    });
    expect(edited.body.order).toMatchObject({ title: "Revised proposal title", version: 2 });

    const session = await createManagerSession("review-detail-manager");
    const path = `/admin/orders/order/${order.orderId}/change/`;
    const page = await fetchAdminPage(state, path, session);
    expect(page.status).toBe(200);
    expect(page.html).toContain("Revised proposal title");
    expect(page.html).not.toContain("Title current");
    expect(page.html.includes("Applied physics")).toBe(true);
    const versionField = page.html.match(/<label[^>]*>Version[^<]*<\/label>[\s\S]{0,500}?<div class="readonly[^"]*">\s*([^<]+)/i);
    expect(versionField?.[1].trim()).toBe("2");
    expect(page.html).toContain("Use the latest &lt;notes&gt;");
    expect(page.html).toContain("Rush · 850 Stars · 3 days");
    expect(page.html).toContain("425 Stars · 100 Wallet credits · 325 external Stars");
    expect(page.html).not.toContain(payment.payload);
    expect(page.html).not.toContain("charge-current");

    expect(page.csrfToken).not.toBe("");
    expect(page.csrfCookie).not.toBe("");
    const posted = await postAdminForm(state, path, session, page, { title: "Manager edit" });
    expect(posted.status).toBe(403);
    const detail = await order.update({ kind: "callback", text: `order:${order.reference}` });
    expect(detail.body.order).toMatchObject({ title: "Revised proposal title", version: 2 });

    const other = "980202";
    const foreign = await order.update({ kind: "callback", text: `order:${order.reference}` }, other);
    expect(foreign.status).toBe(404);
    const otherHistory = await order.update({ kind: "callback", text: "view:order_history" }, other);
    expect(otherHistory.body.message).not.toContain(order.reference);

    const control = await fetch(`${state.telegramApiBaseUrl}/__control`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ memberships: { "980201": { status: "left" } } }),
    });
    expect(control.status).toBe(200);
    const blocked = await order.update({ kind: "callback", text: "view:order_history" });
    expect(blocked).toMatchObject({ status: 403, body: { reason: "channel_membership_required" } });
    expect(JSON.stringify(blocked.body)).not.toContain(order.reference);
    const blockedDetail = await order.update({ kind: "callback", text: `order:${order.reference}` });
    expect(blockedDetail.status).toBe(403);
  } finally {
    await client.end();
  }
}, 30_000);
