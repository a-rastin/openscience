import pg from "pg";
import { expect, test } from "vitest";
import {
  createManagerSession,
  fetchAdminPage,
  postAdminForm,
} from "../harness/admin";
import { readHarnessState } from "../harness/state";

test("Profile edits reject forged Telegram identity, first Deposit, Wallet balance and invitation attribution changes while keeping links intact", async () => {
  const state = readHarnessState();
  const username = "customer-profile-manager-110303";
  const sessionid = await createManagerSession(username);
  const client = new pg.Client({ ...state.database });
  await client.connect();
  const customerIds: number[] = [];
  let orderId: number | undefined;
  let rewardId: number | undefined;
  try {
    const insertCustomer = async (
      telegramId: number,
      name: string,
      deposit: string | null = null,
    ) => {
      const row = await client.query(
        `INSERT INTO access_customer
           (telegram_id, display_name, first_deposit_settled_at)
         VALUES ($1, $2, $3) RETURNING id::int AS id`,
        [telegramId, name, deposit],
      );
      const id = row.rows[0].id as number;
      customerIds.push(id);
      return id;
    };
    const inviterId = await insertCustomer(110331, "Inviter 110303");
    const targetId = await insertCustomer(
      110303,
      "Target 110303",
      "2026-10-01T12:00:00Z",
    );
    const invitedId = await insertCustomer(110332, "Invited 110303");
    const grantId = (
      await client.query(
        `INSERT INTO wallet_walletgrant
           (customer_id, source_reference, amount, offering_scope, created_at)
         VALUES ($1, 'profile-wallet-110303', 100, '[]'::jsonb, NOW())
         RETURNING id::int AS id`,
        [targetId],
      )
    ).rows[0].id as number;
    await client.query(
      `INSERT INTO wallet_walletledgerentry
         (customer_id, grant_id, amount, created_at)
       VALUES ($1, $2, 100, NOW())`,
      [targetId, grantId],
    );
    await client.query(
      "UPDATE access_customer SET wallet_version = 1 WHERE id = $1",
      [targetId],
    );
    await client.query(
      `INSERT INTO referrals_invitationlink
         (customer_id, token, created_at)
       VALUES ($1, 'keep-invitation-token-110303', NOW())`,
      [targetId],
    );
    await client.query(
      `INSERT INTO referrals_invitation
         (inviter_id, invited_id, created_at)
       VALUES ($1, $2, NOW()), ($2, $3, NOW())`,
      [inviterId, targetId, invitedId],
    );
    orderId = (
      await client.query(
        `INSERT INTO orders_order
           (customer_id, reference, title, researcher_name, state,
            offering, intake_completed, version)
         VALUES ($1, 'forged-history-order-110303', 'Invited Order 110303',
                 'Researcher 110303', 'delivered', 'thesis_proposal',
                 TRUE, 1)
         RETURNING id::int AS id`,
        [invitedId],
      )
    ).rows[0].id as number;
    const rewardGrantId = (
      await client.query(
        `INSERT INTO wallet_walletgrant
           (customer_id, source_reference, amount, offering_scope, created_at)
         VALUES ($1, 'referral-reward:forged-history-order-110303', 100,
                 '[]'::jsonb, NOW())
         RETURNING id::int AS id`,
        [targetId],
      )
    ).rows[0].id as number;
    rewardId = (
      await client.query(
        `INSERT INTO referrals_reward
           (inviter_id, order_id, grant_id, credits, created_at)
         VALUES ($1, $2, $3, 100, NOW())
         RETURNING id::int AS id`,
        [targetId, orderId, rewardGrantId],
      )
    ).rows[0].id as number;

    const changePath = `/admin/access/customer/${targetId}/change/`;
    const profilePath = `/admin/access/customer/${targetId}/edit-profile/`;
    const dashboard = await fetchAdminPage(state, changePath, sessionid);
    expect(dashboard.status, dashboard.html.slice(0, 500)).toBe(200);
    const direct = await postAdminForm(
      state,
      changePath,
      sessionid,
      dashboard,
      {
        display_name: "Direct Forged 110303",
        telegram_id: "999110303",
        _save: "Save",
      },
    );
    expect(direct.status).toBe(403);
    const profile = await fetchAdminPage(state, profilePath, sessionid);
    expect(profile.status, profile.html.slice(0, 500)).toBe(200);
    const profiled = await postAdminForm(
      state,
      profilePath,
      sessionid,
      profile,
      {
        display_name: "Profile Updated 110303",
        expected_version: "1",
        correlation_key: "customer-profile-forged-110303",
        reason: "Profile update",
        telegram_id: "999110303",
        first_deposit_settled_at: "2030-01-01T00:00:00Z",
        wallet_version: "77",
        available: "999999",
        allocated: "999999",
        inviter: String(inviterId),
        invited: String(inviterId),
        token: "forged-token-110303",
        grant: String(inviterId),
        reward_order: String(orderId),
      },
    );
    expect(profiled.status, profiled.html.slice(0, 500)).toBe(302);
    const customerRow = await client.query(
      `SELECT telegram_id, display_name, version, wallet_version,
              first_deposit_settled_at
       FROM access_customer WHERE id = $1`,
      [targetId],
    );
    expect(customerRow.rows[0]).toMatchObject({
      telegram_id: 110303,
      display_name: "Profile Updated 110303",
      version: 2,
      wallet_version: 1,
    });
    expect(String(customerRow.rows[0].first_deposit_settled_at)).toContain(
      "2026-10-01",
    );
    const linkRow = await client.query(
      "SELECT token FROM referrals_invitationlink WHERE customer_id = $1",
      [targetId],
    );
    expect(linkRow.rows).toEqual([{ token: "keep-invitation-token-110303" }]);
    const invitations = await client.query(
      `SELECT inviter_id::int AS inviter_id, invited_id::int AS invited_id
       FROM referrals_invitation
       WHERE inviter_id IN ($1, $2) OR invited_id IN ($1, $2)
       ORDER BY id`,
      [targetId, invitedId],
    );
    expect(invitations.rows).toEqual([
      { inviter_id: inviterId, invited_id: targetId },
      { inviter_id: targetId, invited_id: invitedId },
    ]);
    const rewardRow = await client.query(
      `SELECT inviter_id::int AS inviter_id, order_id::int AS order_id,
              grant_id::int AS grant_id, credits
       FROM referrals_reward WHERE id = $1`,
      [rewardId],
    );
    expect(rewardRow.rows).toEqual([
      {
        inviter_id: targetId,
        order_id: orderId,
        grant_id: rewardGrantId,
        credits: 100,
      },
    ]);
    const orderRow = await client.query(
      "SELECT customer_id::int AS customer_id FROM orders_order WHERE id = $1",
      [orderId],
    );
    expect(orderRow.rows[0].customer_id).toBe(invitedId);
  } finally {
    await client
      .query(
        `DELETE FROM audit_manageraction
         WHERE correlation_key = 'customer-profile-forged-110303'`,
      )
      .catch(() => {});
    if (rewardId !== undefined) {
      await client
        .query("DELETE FROM referrals_reward WHERE id = $1", [rewardId])
        .catch(() => {});
    }
    if (orderId !== undefined) {
      await client
        .query("DELETE FROM orders_order WHERE id = $1", [orderId])
        .catch(() => {});
    }
    if (customerIds.length > 0) {
      await client
        .query(
          "DELETE FROM referrals_invitation WHERE inviter_id = ANY($1) OR invited_id = ANY($1)",
          [customerIds],
        )
        .catch(() => {});
      await client
        .query(
          "DELETE FROM referrals_invitationlink WHERE customer_id = ANY($1)",
          [customerIds],
        )
        .catch(() => {});
      await client
        .query(
          "DELETE FROM wallet_walletledgerentry WHERE customer_id = ANY($1)",
          [customerIds],
        )
        .catch(() => {});
      await client
        .query(
          "DELETE FROM wallet_walletgrant WHERE customer_id = ANY($1)",
          [customerIds],
        )
        .catch(() => {});
      await client
        .query("DELETE FROM access_customer WHERE id = ANY($1)", [customerIds])
        .catch(() => {});
    }
    await client.end();
  }
}, 30_000);
