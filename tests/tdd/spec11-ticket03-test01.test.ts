import pg from "pg";
import { expect, test } from "vitest";
import {
  createManagerSession,
  fetchAdminPage,
  postAdminForm,
} from "../harness/admin";
import { readHarnessState } from "../harness/state";

test("Two Managers editing the same Customer version preserve the winning edit, show the latest version and allow reviewed resubmission", async () => {
  const state = readHarnessState();
  const managerA = "customer-profile-manager-a-110301";
  const managerB = "customer-profile-manager-b-110301";
  const sessionA = await createManagerSession(managerA);
  const sessionB = await createManagerSession(managerB);
  const client = new pg.Client({ ...state.database });
  await client.connect();
  let customerId: number | undefined;
  try {
    const managerARow = await client.query(
      "SELECT id::int AS id FROM auth_user WHERE username = $1",
      [managerA],
    );
    const managerBRow = await client.query(
      "SELECT id::int AS id FROM auth_user WHERE username = $1",
      [managerB],
    );
    customerId = (
      await client.query(
        `INSERT INTO access_customer (telegram_id, display_name)
         VALUES (110301, 'Original Customer 110301') RETURNING id::int AS id`,
      )
    ).rows[0].id as number;
    const path = `/admin/access/customer/${customerId}/edit-profile/`;
    const page = await fetchAdminPage(state, path, sessionA);
    expect(page.status, page.html.slice(0, 500)).toBe(200);
    expect(page.html).toContain('name="display_name"');
    expect(page.html).toContain('name="expected_version"');

    const winningFields = {
      display_name: "Winning Name 110301",
      expected_version: "1",
      correlation_key: "customer-profile-win-110301",
      reason: "Profile correction",
    };
    const saved = await postAdminForm(
      state,
      path,
      sessionA,
      page,
      winningFields,
    );
    expect(saved.status, saved.html.slice(0, 500)).toBe(302);
    const winning = await client.query(
      "SELECT display_name, version FROM access_customer WHERE id = $1",
      [customerId],
    );
    expect(winning.rows[0]).toEqual({
      display_name: "Winning Name 110301",
      version: 2,
    });
    const winnerActions = await client.query(
      `SELECT manager_id::int AS manager_id, target_type, target_id, operation,
              correlation_key, reason, "before", "after"
       FROM audit_manageraction
       WHERE correlation_key = 'customer-profile-win-110301'`,
    );
    expect(winnerActions.rows).toHaveLength(1);
    const winnerAction = winnerActions.rows[0];
    expect(winnerAction).toMatchObject({
      manager_id: managerARow.rows[0].id,
      target_type: "customer",
      target_id: String(customerId),
      operation: "update_customer_profile",
      correlation_key: "customer-profile-win-110301",
      reason: "Profile correction",
    });
    expect(winnerAction.before.display_name).toBe("[REDACTED]");
    expect(winnerAction.after.display_name).toBe("[REDACTED]");
    const serialized = JSON.stringify(winnerAction);
    expect(serialized).not.toContain("Original Customer 110301");
    expect(serialized).not.toContain("Winning Name 110301");

    const replayed = await postAdminForm(
      state,
      path,
      sessionA,
      page,
      winningFields,
    );
    expect(replayed.status, replayed.html.slice(0, 500)).toBe(302);
    const afterReplay = await client.query(
      "SELECT display_name, version FROM access_customer WHERE id = $1",
      [customerId],
    );
    expect(afterReplay.rows[0]).toEqual({
      display_name: "Winning Name 110301",
      version: 2,
    });
    const replayCount = await client.query(
      `SELECT COUNT(*)::int AS count FROM audit_manageraction
       WHERE correlation_key = 'customer-profile-win-110301'`,
    );
    expect(replayCount.rows[0].count).toBe(1);

    const stale = await postAdminForm(
      state,
      path,
      sessionB,
      page,
      {
        display_name: "Stale Name 110301",
        expected_version: "1",
        correlation_key: "customer-profile-stale-110301",
        reason: "Stale edit",
      },
    );
    expect(stale.status).toBe(409);
    expect(stale.html).toContain("Winning Name 110301");
    expect(stale.html).toContain("Latest version is 2");
    expect(stale.html).toContain('value="2"');
    const afterStale = await client.query(
      "SELECT display_name, version FROM access_customer WHERE id = $1",
      [customerId],
    );
    expect(afterStale.rows[0]).toEqual({
      display_name: "Winning Name 110301",
      version: 2,
    });
    const staleActions = await client.query(
      `SELECT COUNT(*)::int AS count FROM audit_manageraction
       WHERE correlation_key = 'customer-profile-stale-110301'`,
    );
    expect(staleActions.rows[0].count).toBe(0);

    const reviewed = await postAdminForm(
      state,
      path,
      sessionB,
      page,
      {
        display_name: "Reviewed Name 110301",
        expected_version: "2",
        correlation_key: "customer-profile-reviewed-110301",
        reason: "Reviewed resubmission",
      },
    );
    expect(reviewed.status, reviewed.html.slice(0, 500)).toBe(302);
    const afterReviewed = await client.query(
      "SELECT display_name, version FROM access_customer WHERE id = $1",
      [customerId],
    );
    expect(afterReviewed.rows[0]).toEqual({
      display_name: "Reviewed Name 110301",
      version: 3,
    });
    const reviewedAction = await client.query(
      `SELECT manager_id::int AS manager_id, "before", "after"
       FROM audit_manageraction
       WHERE correlation_key = 'customer-profile-reviewed-110301'`,
    );
    expect(reviewedAction.rows).toHaveLength(1);
    expect(reviewedAction.rows[0].manager_id).toBe(
      managerBRow.rows[0].id,
    );
    expect(reviewedAction.rows[0].before.version).toBe(2);
    expect(reviewedAction.rows[0].after.version).toBe(3);
  } finally {
    await client
      .query(
        `DELETE FROM audit_manageraction
         WHERE correlation_key IN (
           'customer-profile-win-110301',
           'customer-profile-stale-110301',
           'customer-profile-reviewed-110301'
         )`,
      )
      .catch(() => {});
    if (customerId !== undefined) {
      await client
        .query("DELETE FROM access_customer WHERE id = $1", [customerId])
        .catch(() => {});
    }
    await client.end();
  }
}, 30_000);
