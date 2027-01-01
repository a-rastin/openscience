import pg from "pg";
import { expect, test } from "vitest";
import {
  cookieValue,
  createManagerAccount,
  fetchAdminPage,
  postAdminForm,
} from "../harness/admin";
import { totpCode } from "../harness/mfa";
import { readHarnessState } from "../harness/state";

test("A failed audit write rolls back a dashboard rate change and retrying the same change commits both", async () => {
  const state = readHarnessState();
  const now = "2026-10-01T12:00:00Z";
  await fetch(`${state.telegramApiBaseUrl}/__control/clock`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ now }),
  });
  const username = "audit-rate-manager-110201";
  const password = "audit rate manager password";
  const secret = "JBSWY3DPEHPK3PXP";
  const { userId } = await createManagerAccount(username, password, secret);
  const loginPage = await fetchAdminPage(state, "/admin/login/");
  const passwordStep = await postAdminForm(
    state,
    "/admin/login/",
    undefined,
    loginPage,
    { username, password },
  );
  const pendingSession = cookieValue(passwordStep.setCookies, "sessionid");
  const mfaPage = await fetchAdminPage(state, "/admin/mfa/", pendingSession);
  const verified = await postAdminForm(
    state,
    "/admin/mfa/",
    pendingSession,
    mfaPage,
    { code: totpCode(secret, Date.parse(now)) },
  );
  expect(verified.status).toBe(302);
  const sessionid =
    cookieValue(verified.setCookies, "sessionid") || pendingSession;

  const client = new pg.Client({ ...state.database });
  await client.connect();
  let rateId: number | undefined;
  let original: Record<string, number> | undefined;
  try {
    const result = await client.query(
      `SELECT r.id::int AS id, r.base_price, r.rush_surcharge,
              r.standard_days, r.rush_days, r.version
       FROM catalog_rate r
       JOIN catalog_offering o ON o.id = r.offering_id
       JOIN catalog_degree d ON d.id = r.degree_id
       WHERE o.key = 'thesis' AND d.key = 'phd'`,
    );
    const rate = result.rows[0];
    rateId = rate.id;
    original = {
      base_price: rate.base_price,
      rush_surcharge: rate.rush_surcharge,
      standard_days: rate.standard_days,
      rush_days: rate.rush_days,
      version: rate.version,
    };
    await client.query(
      `CREATE OR REPLACE FUNCTION fail_spec11_t02_audit() RETURNS trigger AS $$
       BEGIN
         IF NEW.operation = 'update_rate' THEN
           RAISE EXCEPTION 'injected audit failure 110201';
         END IF;
         RETURN NEW;
       END;
       $$ LANGUAGE plpgsql`,
    );
    await client.query(
      "CREATE TRIGGER fail_spec11_t02_audit_trigger BEFORE INSERT ON audit_manageraction FOR EACH ROW EXECUTE FUNCTION fail_spec11_t02_audit()",
    );

    const path = `/admin/catalog/rate/${rateId}/change/`;
    const page = await fetchAdminPage(state, path, sessionid);
    expect(page.status, page.html.slice(0, 500)).toBe(200);
    expect(page.html).toContain('name="correlation_key"');
    expect(page.html).toContain('name="reason"');
    const fields = {
      base_price: "3200",
      rush_surcharge: "950",
      standard_days: "22",
      rush_days: "8",
      version: String(original.version),
      correlation_key: "rate-audit-fail-110201",
      reason: "Pricing review",
      _save: "Save",
    };
    const failed = await postAdminForm(
      state,
      path,
      sessionid,
      page,
      fields,
    );
    expect(failed.status).toBe(503);

    const unchanged = await client.query(
      `SELECT base_price, rush_surcharge, standard_days, rush_days, version
       FROM catalog_rate WHERE id = $1`,
      [rateId],
    );
    expect(unchanged.rows[0]).toMatchObject(original);
    const failedAudit = await client.query(
      "SELECT COUNT(*)::int AS count FROM audit_manageraction WHERE correlation_key = $1",
      ["rate-audit-fail-110201"],
    );
    expect(failedAudit.rows[0].count).toBe(0);

    await client.query(
      "DROP TRIGGER fail_spec11_t02_audit_trigger ON audit_manageraction",
    );
    const retried = await postAdminForm(
      state,
      path,
      sessionid,
      page,
      fields,
    );
    expect(retried.status, retried.html.slice(0, 500)).toBe(302);

    const committed = await client.query(
      `SELECT base_price, rush_surcharge, standard_days, rush_days, version
       FROM catalog_rate WHERE id = $1`,
      [rateId],
    );
    expect(committed.rows[0]).toMatchObject({
      base_price: 3200,
      rush_surcharge: 950,
      standard_days: 22,
      rush_days: 8,
      version: original.version + 1,
    });
    const actions = await client.query(
      `SELECT manager_id::int AS manager_id, target_type, target_id, operation,
              correlation_key, reason, created_at, "before", "after"
       FROM audit_manageraction WHERE correlation_key = $1`,
      ["rate-audit-fail-110201"],
    );
    expect(actions.rows).toHaveLength(1);
    expect(actions.rows[0]).toMatchObject({
      manager_id: userId,
      target_type: "rate",
      target_id: String(rateId),
      operation: "update_rate",
      correlation_key: "rate-audit-fail-110201",
      reason: "Pricing review",
    });
    expect(actions.rows[0].created_at).not.toBeNull();
    expect(actions.rows[0].before).toEqual({
      base_price: original.base_price,
      rush_surcharge: original.rush_surcharge,
      standard_days: original.standard_days,
      rush_days: original.rush_days,
    });
    expect(actions.rows[0].after).toEqual({
      base_price: 3200,
      rush_surcharge: 950,
      standard_days: 22,
      rush_days: 8,
    });
  } finally {
    if (rateId !== undefined && original) {
      await client
        .query(
          `UPDATE catalog_rate
           SET base_price = $1, rush_surcharge = $2, standard_days = $3,
               rush_days = $4, version = $5
           WHERE id = $6`,
          [
            original.base_price,
            original.rush_surcharge,
            original.standard_days,
            original.rush_days,
            original.version,
            rateId,
          ],
        )
        .catch(() => {});
    }
    await client
      .query(
        "DELETE FROM audit_manageraction WHERE correlation_key = $1",
        ["rate-audit-fail-110201"],
      )
      .catch(() => {});
    await client
      .query(
        "DROP TRIGGER IF EXISTS fail_spec11_t02_audit_trigger ON audit_manageraction",
      )
      .catch(() => {});
    await client
      .query("DROP FUNCTION IF EXISTS fail_spec11_t02_audit()")
      .catch(() => {});
    await client.end();
  }
}, 30_000);
