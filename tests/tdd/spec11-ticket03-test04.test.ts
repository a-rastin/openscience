import pg from "pg";
import { expect, test } from "vitest";
import { createManagerSession, fetchAdminPage } from "../harness/admin";
import { readHarnessState } from "../harness/state";

function section(html: string, start: string, end?: string): string {
  const begin = html.indexOf(start);
  if (begin < 0) return "";
  if (!end) return html.slice(begin);
  const finish = html.indexOf(end, begin);
  return finish < 0 ? html.slice(begin) : html.slice(begin, finish);
}

test("Customer records follow each owned Order and distinguish inviter, invited Customers, Referral Rewards and empty history", async () => {
  const state = readHarnessState();
  const username = "customer-history-manager-110304";
  const sessionid = await createManagerSession(username);
  const client = new pg.Client({ ...state.database });
  await client.connect();
  const customerIds: number[] = [];
  const orderIds: number[] = [];
  try {
    const insertCustomer = async (telegramId: number, name: string) => {
      const row = await client.query(
        `INSERT INTO access_customer (telegram_id, display_name)
         VALUES ($1, $2) RETURNING id::int AS id`,
        [telegramId, name],
      );
      const id = row.rows[0].id as number;
      customerIds.push(id);
      return id;
    };
    const insertOrder = async (
      customerId: number,
      reference: string,
      title: string,
      orderState: string,
    ) => {
      const row = await client.query(
        `INSERT INTO orders_order
           (customer_id, reference, title, researcher_name, state,
            offering, intake_completed, version)
         VALUES ($1, $2, $3, 'Researcher', $4, 'thesis_proposal', TRUE, 1)
         RETURNING id::int AS id`,
        [customerId, reference, title, orderState],
      );
      const id = row.rows[0].id as number;
      orderIds.push(id);
      return id;
    };
    const inviterId = await insertCustomer(110341, "History Inviter 110304");
    const targetId = await insertCustomer(110342, "History Target 110304");
    const invitedBId = await insertCustomer(110343, "History Invited B 110304");
    const invitedCId = await insertCustomer(110344, "History Invited C 110304");
    const otherId = await insertCustomer(110345, "History Other 110304");
    const emptyId = await insertCustomer(110346, "History Empty 110304");
    const firstOrderId = await insertOrder(
      targetId,
      "history-target-first-110304",
      "History Target First 110304",
      "intake",
    );
    const repeatOrderId = await insertOrder(
      targetId,
      "history-target-repeat-110304",
      "History Target Repeat 110304",
      "delivered",
    );
    const otherOrderId = await insertOrder(
      otherId,
      "history-other-order-110304",
      "History Other Order 110304",
      "awaiting_review",
    );
    const rewardBOrderId = await insertOrder(
      invitedBId,
      "history-reward-b-110304",
      "History Reward B 110304",
      "delivered",
    );
    const rewardCOrderId = await insertOrder(
      invitedCId,
      "history-reward-c-110304",
      "History Reward C 110304",
      "delivered",
    );
    await client.query(
      `INSERT INTO referrals_invitation
         (inviter_id, invited_id, created_at)
       VALUES ($1, $2, NOW()), ($2, $3, NOW()), ($2, $4, NOW())`,
      [inviterId, targetId, invitedBId, invitedCId],
    );
    await client.query(
      `INSERT INTO referrals_reward
         (inviter_id, order_id, credits, created_at)
       VALUES ($1, $2, 100, NOW()), ($1, $3, 100, NOW())`,
      [targetId, rewardBOrderId, rewardCOrderId],
    );

    const record = await fetchAdminPage(
      state,
      `/admin/access/customer/${targetId}/change/`,
      sessionid,
    );
    expect(record.status, record.html.slice(0, 500)).toBe(200);
    const orderSection = section(
      record.html,
      "<h2>Order history</h2>",
      "<h2>Invitation attribution</h2>",
    );
    expect(orderSection).toContain("history-target-first-110304");
    expect(orderSection).toContain("history-target-repeat-110304");
    expect(orderSection).toContain(
      `/admin/orders/order/${firstOrderId}/change/`,
    );
    expect(orderSection).toContain(
      `/admin/orders/order/${repeatOrderId}/change/`,
    );
    expect(orderSection).not.toContain("history-other-order-110304");
    expect(orderSection).not.toContain("History Other Order 110304");

    const referralSection = section(
      record.html,
      "<h2>Invitation attribution</h2>",
    );
    const inviterSection = section(
      referralSection,
      "<h3>Inviter</h3>",
      "<h3>Invited Customers</h3>",
    );
    const invitedSection = section(
      referralSection,
      "<h3>Invited Customers</h3>",
      "<h3>Referral Rewards</h3>",
    );
    const rewardsSection = section(
      referralSection,
      "<h3>Referral Rewards</h3>",
    );
    expect(inviterSection).toContain("History Inviter 110304");
    expect(inviterSection).toContain(
      `/admin/access/customer/${inviterId}/change/`,
    );
    expect(invitedSection).toContain("History Invited B 110304");
    expect(invitedSection).toContain("History Invited C 110304");
    expect(invitedSection).not.toContain("History Inviter 110304");
    expect(invitedSection).not.toContain("History Target 110304");
    expect(rewardsSection).toContain("history-reward-b-110304");
    expect(rewardsSection).toContain("history-reward-c-110304");
    expect((rewardsSection.match(/100/g) ?? []).length).toBeGreaterThanOrEqual(
      2,
    );

    for (const [orderId, reference, title] of [
      [firstOrderId, "history-target-first-110304", "History Target First 110304"],
      [
        repeatOrderId,
        "history-target-repeat-110304",
        "History Target Repeat 110304",
      ],
    ] as const) {
      const detail = await fetchAdminPage(
        state,
        `/admin/orders/order/${orderId}/change/`,
        sessionid,
      );
      expect(detail.status, detail.html.slice(0, 500)).toBe(200);
      expect(detail.html).toContain(reference);
      expect(detail.html).toContain(title);
    }

    const empty = await fetchAdminPage(
      state,
      `/admin/access/customer/${emptyId}/change/`,
      sessionid,
    );
    expect(empty.status, empty.html.slice(0, 500)).toBe(200);
    expect(empty.html).toContain("No Orders");
    expect(empty.html).toContain("No inviter attribution");
    expect(empty.html).toContain("No invited Customers");
    expect(empty.html).toContain("No Referral Rewards");
    expect(empty.html).not.toContain("history-target-first-110304");
    expect(empty.html).not.toContain("history-reward-b-110304");
  } finally {
    if (customerIds.length > 0) {
      await client
        .query("DELETE FROM referrals_reward WHERE inviter_id = ANY($1)", [
          customerIds,
        ])
        .catch(() => {});
      await client
        .query(
          "DELETE FROM referrals_invitation WHERE inviter_id = ANY($1) OR invited_id = ANY($1)",
          [customerIds],
        )
        .catch(() => {});
    }
    if (orderIds.length > 0) {
      await client
        .query("DELETE FROM orders_order WHERE id = ANY($1)", [orderIds])
        .catch(() => {});
    }
    if (customerIds.length > 0) {
      await client
        .query("DELETE FROM access_customer WHERE id = ANY($1)", [customerIds])
        .catch(() => {});
    }
    await client.end();
  }
}, 30_000);
