import pg from "pg";
import { expect, test } from "vitest";
import {
  createManagerSession,
  fetchAdminPage,
  postAdminForm,
} from "../harness/admin";
import { readHarnessState } from "../harness/state";

test("Saving a valid display name reloads the record with redacted audit while overlong input makes no change", async () => {
  const state = readHarnessState();
  const username = "customer-profile-manager-110302";
  const sessionid = await createManagerSession(username);
  const client = new pg.Client({ ...state.database });
  await client.connect();
  let customerId: number | undefined;
  try {
    customerId = (
      await client.query(
        `INSERT INTO access_customer (telegram_id, display_name)
         VALUES (110302, 'Original Profile 110302') RETURNING id::int AS id`,
      )
    ).rows[0].id as number;
    const changePath = `/admin/access/customer/${customerId}/change/`;
    const profilePath = `/admin/access/customer/${customerId}/edit-profile/`;
    const record = await fetchAdminPage(state, changePath, sessionid);
    expect(record.status, record.html.slice(0, 500)).toBe(200);
    expect(record.html).toContain(profilePath);

    const profile = await fetchAdminPage(state, profilePath, sessionid);
    expect(profile.status, profile.html.slice(0, 500)).toBe(200);
    const saved = await postAdminForm(state, profilePath, sessionid, profile, {
      display_name: "Valid Saved Name 110302",
      expected_version: "1",
      correlation_key: "customer-profile-valid-110302",
      reason: "Profile review",
    });
    expect(saved.status, saved.html.slice(0, 500)).toBe(302);
    const reloaded = await fetchAdminPage(state, changePath, sessionid);
    expect(reloaded.status).toBe(200);
    expect(reloaded.html).toContain("Valid Saved Name 110302");
    expect(reloaded.html).not.toContain("Original Profile 110302");

    const actions = await client.query(
      `SELECT target_type, target_id, operation, reason, "before", "after"
       FROM audit_manageraction
       WHERE correlation_key = 'customer-profile-valid-110302'`,
    );
    expect(actions.rows).toHaveLength(1);
    const action = actions.rows[0];
    expect(action).toMatchObject({
      target_type: "customer",
      target_id: String(customerId),
      operation: "update_customer_profile",
    });
    expect(action.before.display_name).toBe("[REDACTED]");
    expect(action.after.display_name).toBe("[REDACTED]");
    const serialized = JSON.stringify(action);
    expect(serialized).not.toContain("Original Profile 110302");
    expect(serialized).not.toContain("Valid Saved Name 110302");

    const overlong = await postAdminForm(
      state,
      profilePath,
      sessionid,
      profile,
      {
        display_name: "X".repeat(256),
        expected_version: "2",
        correlation_key: "customer-profile-overlong-110302",
        reason: "Overlong attempt",
      },
    );
    expect(overlong.status).toBe(400);
    const afterOverlong = await client.query(
      "SELECT display_name, version FROM access_customer WHERE id = $1",
      [customerId],
    );
    expect(afterOverlong.rows[0]).toEqual({
      display_name: "Valid Saved Name 110302",
      version: 2,
    });
    const overlongActions = await client.query(
      `SELECT COUNT(*)::int AS count FROM audit_manageraction
       WHERE correlation_key = 'customer-profile-overlong-110302'`,
    );
    expect(overlongActions.rows[0].count).toBe(0);
  } finally {
    await client
      .query(
        `DELETE FROM audit_manageraction
         WHERE correlation_key IN (
           'customer-profile-valid-110302',
           'customer-profile-overlong-110302'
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
