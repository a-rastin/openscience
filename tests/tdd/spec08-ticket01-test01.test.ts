import pg from "pg";
import { expect, test } from "vitest";
import { createManagerSession, fetchAdminPage } from "../harness/admin";
import { readHarnessState } from "../harness/state";
import { seedReviewOrder } from "./spec08-ticket01-fixtures";

test("The Manager sees each settled Order once while its Customer sees awaiting review in Order history", async () => {
  const state = readHarnessState();
  const client = new pg.Client({ ...state.database, database: state.database.name });
  await client.connect();
  try {
    const session = await createManagerSession("review-list-manager");
    const path = "/admin/orders/order/";
    const unpaid = await seedReviewOrder(client, state, "980101", "unpaid", 0);
    const approved = await seedReviewOrder(client, state, "980102", "approved", 0);
    const wallet = await seedReviewOrder(client, state, "980103", "wallet", 425);
    const stars = await seedReviewOrder(client, state, "980104", "stars", 0);
    const mixed = await seedReviewOrder(client, state, "980105", "mixed", 100);
    await approved.checkout();
    await wallet.checkout();
    await (await stars.checkout())!.settle();
    const mixedPayment = (await mixed.checkout())!;
    await mixedPayment.settle();
    await mixedPayment.settle();

    expect((await fetchAdminPage(state, path)).status).toBe(302);
    const list = await fetchAdminPage(state, path, session);
    expect(list.status).toBe(200);
    for (const order of [unpaid, approved]) {
      expect(list.html).not.toContain(order.reference);
    }
    for (const order of [wallet, stars, mixed]) {
      expect(list.html.split(order.reference)).toHaveLength(2);
      const history = await order.update({ kind: "callback", text: "view:order_history" });
      expect(history.body.message).toContain(order.reference);
      expect(history.body.message).toContain("در انتظار بررسی");
    }

    await client.query("UPDATE orders_order SET state = 'accepted' WHERE id = $1", [wallet.orderId]);
    await client.query("UPDATE orders_order SET state = 'declined' WHERE id = $1", [stars.orderId]);
    const remaining = await fetchAdminPage(state, path, session);
    expect(remaining.html).not.toContain(wallet.reference);
    expect(remaining.html).not.toContain(stars.reference);
    expect(remaining.html).toContain(mixed.reference);
  } finally {
    await client.end();
  }
}, 30_000);
