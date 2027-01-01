import pg from "pg";
import { expect, test } from "vitest";
import {
  createManagerSession,
  fetchAdminPage,
  postAdminForm,
} from "../harness/admin";
import { readHarnessState } from "../harness/state";

test("Invalid and stale configuration edits are rejected while failed audit writes roll back settings and identical retries commit once", async () => {
  const state = readHarnessState();
  const sessionid = await createManagerSession("manager-110504");
  const client = new pg.Client({ ...state.database });
  await client.connect();
  let original:
    | {
        terms: string;
        support_telegram: string;
        support_email: string;
        synthetic_data_terms: string;
        synthetic_data_terms_version: number;
        version: number;
      }
    | undefined;
  let discountId: number | undefined;
  try {
    const configPath = "/admin/access/configuration/1/change/";
    const configPage = await fetchAdminPage(state, configPath, sessionid);
    expect(configPage.status, configPage.html.slice(0, 500)).toBe(200);
    original = (
      await client.query(
        `SELECT terms, support_telegram, support_email, synthetic_data_terms,
                synthetic_data_terms_version, version
         FROM access_configuration WHERE id = 1`,
      )
    ).rows[0] as typeof original;

    const invalidPayloads = [
      {
        terms: "   ",
        support_telegram: original.support_telegram,
        support_email: original.support_email,
        synthetic_data_terms: original.synthetic_data_terms,
        version: String(original.version),
        correlation_key: "config-invalid-terms-110504",
        reason: "Invalid terms",
        _save: "Save",
      },
      {
        terms: "Valid terms 110504",
        support_telegram: original.support_telegram,
        support_email: "not-an-email",
        synthetic_data_terms: original.synthetic_data_terms,
        version: String(original.version),
        correlation_key: "config-invalid-email-110504",
        reason: "Invalid email",
        _save: "Save",
      },
      {
        terms: "Valid terms 110504",
        support_telegram: "not a valid telegram handle",
        support_email: original.support_email,
        synthetic_data_terms: original.synthetic_data_terms,
        version: String(original.version),
        correlation_key: "config-invalid-telegram-110504",
        reason: "Invalid telegram",
        _save: "Save",
      },
    ];
    for (const payload of invalidPayloads) {
      const rejected = await postAdminForm(
        state,
        configPath,
        sessionid,
        configPage,
        payload,
      );
      expect([200, 400]).toContain(rejected.status);
      expect(rejected.html.length).toBeGreaterThan(0);
      const unchanged = (
        await client.query(
          `SELECT terms, support_telegram, support_email, synthetic_data_terms,
                  synthetic_data_terms_version, version
           FROM access_configuration WHERE id = 1`,
        )
      ).rows[0];
      expect(unchanged).toEqual(original);
      expect(
        (
          await client.query(
            "SELECT count(*)::int AS count FROM audit_manageraction WHERE correlation_key = $1",
            [payload.correlation_key],
          )
        ).rows[0].count,
      ).toBe(0);
    }
    const emailRejected = await postAdminForm(
      state,
      configPath,
      sessionid,
      configPage,
      invalidPayloads[1],
    );
    expect(emailRejected.html.toLowerCase()).toContain("email");

    await client.query(
      `UPDATE access_configuration
       SET terms = 'Concurrent terms 110504', version = $1
       WHERE id = 1`,
      [original.version + 1],
    );
    const stale = await postAdminForm(state, configPath, sessionid, configPage, {
      terms: "Stale terms 110504",
      support_telegram: original.support_telegram,
      support_email: original.support_email,
      synthetic_data_terms: original.synthetic_data_terms,
      version: String(original.version),
      correlation_key: "config-stale-110504",
      reason: "Stale edit",
      _save: "Save",
    });
    expect(stale.status, stale.html.slice(0, 500)).toBe(409);
    expect(stale.html).toContain(`Latest version is ${original.version + 1}`);
    expect(stale.html).toContain("Concurrent terms 110504");
    expect(
      (
        await client.query(
          "SELECT terms, version FROM access_configuration WHERE id = 1",
        )
      ).rows[0],
    ).toEqual({
      terms: "Concurrent terms 110504",
      version: original.version + 1,
    });
    expect(
      (
        await client.query(
          "SELECT count(*)::int AS count FROM audit_manageraction WHERE correlation_key = $1",
          ["config-stale-110504"],
        )
      ).rows[0].count,
    ).toBe(0);
    await client.query(
      `UPDATE access_configuration
       SET terms = $1, version = $2
       WHERE id = 1`,
      [original.terms, original.version],
    );

    await client.query(
      `CREATE OR REPLACE FUNCTION fail_spec11_t05_config_audit() RETURNS trigger AS $$
       BEGIN
         IF NEW.operation = 'update_configuration' THEN
           RAISE EXCEPTION 'injected configuration audit failure 110504';
         END IF;
         RETURN NEW;
       END;
       $$ LANGUAGE plpgsql`,
    );
    await client.query(
      "CREATE TRIGGER fail_spec11_t05_config_audit_trigger BEFORE INSERT ON audit_manageraction FOR EACH ROW EXECUTE FUNCTION fail_spec11_t05_config_audit()",
    );
    const failedPayload = {
      terms: "New terms 110504",
      support_telegram: "@support_110504",
      support_email: "support110504@example.test",
      synthetic_data_terms: original.synthetic_data_terms,
      version: String(original.version),
      correlation_key: "config-fail-110504",
      reason: "Terms refresh",
      _save: "Save",
    };
    const failed = await postAdminForm(
      state,
      configPath,
      sessionid,
      configPage,
      failedPayload,
    );
    expect(failed.status, failed.html.slice(0, 500)).toBe(503);
    expect(
      (
        await client.query(
          `SELECT terms, support_telegram, support_email, synthetic_data_terms,
                  synthetic_data_terms_version, version
           FROM access_configuration WHERE id = 1`,
        )
      ).rows[0],
    ).toEqual(original);
    expect(
      (
        await client.query(
          "SELECT count(*)::int AS count FROM audit_manageraction WHERE correlation_key = $1",
          ["config-fail-110504"],
        )
      ).rows[0].count,
    ).toBe(0);
    await client.query(
      "DROP TRIGGER fail_spec11_t05_config_audit_trigger ON audit_manageraction",
    );

    const retried = await postAdminForm(
      state,
      configPath,
      sessionid,
      configPage,
      failedPayload,
    );
    expect(retried.status, retried.html.slice(0, 500)).toBe(302);
    const committed = (
      await client.query(
        `SELECT terms, support_telegram, support_email, synthetic_data_terms,
                synthetic_data_terms_version, version
         FROM access_configuration WHERE id = 1`,
      )
    ).rows[0];
    expect(committed).toEqual({
      terms: "New terms 110504",
      support_telegram: "@support_110504",
      support_email: "support110504@example.test",
      synthetic_data_terms: original.synthetic_data_terms,
      synthetic_data_terms_version: original.synthetic_data_terms_version,
      version: original.version + 1,
    });
    const repeated = await postAdminForm(
      state,
      configPath,
      sessionid,
      configPage,
      failedPayload,
    );
    expect(repeated.status, repeated.html.slice(0, 500)).toBe(302);
    const configActions = await client.query(
      `SELECT u.username, a.target_type, a.target_id, a.operation, a.reason
       FROM audit_manageraction a
       JOIN auth_user u ON u.id = a.manager_id
       WHERE a.correlation_key = $1`,
      ["config-fail-110504"],
    );
    expect(configActions.rows).toEqual([
      {
        username: "manager-110504",
        target_type: "configuration",
        target_id: "1",
        operation: "update_configuration",
        reason: "Terms refresh",
      },
    ]);

    discountId = (
      await client.query(
        `INSERT INTO wallet_discountcode
           (code, amount, deadline, version, created_at, updated_at)
         VALUES ('RETRY110504', 40, NULL, 1, NOW(), NOW())
         RETURNING id::int AS id`,
      )
    ).rows[0].id as number;
    const discountPath = `/admin/wallet/discountcode/${discountId}/change/`;
    const discountPage = await fetchAdminPage(state, discountPath, sessionid);
    expect(discountPage.status, discountPage.html.slice(0, 500)).toBe(200);
    await client.query(
      `CREATE OR REPLACE FUNCTION fail_spec11_t05_discount_audit() RETURNS trigger AS $$
       BEGIN
         IF NEW.operation = 'update_discount_code' THEN
           RAISE EXCEPTION 'injected discount audit failure 110504';
         END IF;
         RETURN NEW;
       END;
       $$ LANGUAGE plpgsql`,
    );
    await client.query(
      "CREATE TRIGGER fail_spec11_t05_discount_audit_trigger BEFORE INSERT ON audit_manageraction FOR EACH ROW EXECUTE FUNCTION fail_spec11_t05_discount_audit()",
    );
    const discountPayload = {
      code: "RETRY110504",
      amount: "55",
      scope: "shop",
      deadline: "",
      version: "1",
      correlation_key: "discount-fail-110504",
      reason: "Discount edit",
      _save: "Save",
    };
    const failedDiscount = await postAdminForm(
      state,
      discountPath,
      sessionid,
      discountPage,
      discountPayload,
    );
    expect(failedDiscount.status, failedDiscount.html.slice(0, 500)).toBe(503);
    const discountUnchanged = await client.query(
      "SELECT code, amount, version FROM wallet_discountcode WHERE id = $1",
      [discountId],
    );
    expect(discountUnchanged.rows).toEqual([
      { code: "RETRY110504", amount: 40, version: 1 },
    ]);
    expect(
      (
        await client.query(
          "SELECT count(*)::int AS count FROM audit_manageraction WHERE correlation_key = $1",
          ["discount-fail-110504"],
        )
      ).rows[0].count,
    ).toBe(0);
    await client.query(
      "DROP TRIGGER fail_spec11_t05_discount_audit_trigger ON audit_manageraction",
    );

    const discountRetried = await postAdminForm(
      state,
      discountPath,
      sessionid,
      discountPage,
      discountPayload,
    );
    expect(discountRetried.status, discountRetried.html.slice(0, 500)).toBe(302);
    const discountCommitted = await client.query(
      "SELECT code, amount, version FROM wallet_discountcode WHERE id = $1",
      [discountId],
    );
    expect(discountCommitted.rows).toEqual([
      { code: "RETRY110504", amount: 55, version: 2 },
    ]);
    const discountRepeated = await postAdminForm(
      state,
      discountPath,
      sessionid,
      discountPage,
      discountPayload,
    );
    expect(discountRepeated.status, discountRepeated.html.slice(0, 500)).toBe(
      302,
    );
    const discountConflict = await postAdminForm(
      state,
      discountPath,
      sessionid,
      discountPage,
      { ...discountPayload, amount: "70" },
    );
    expect(discountConflict.status, discountConflict.html.slice(0, 500)).toBe(
      409,
    );
    const discountActions = await client.query(
      `SELECT u.username, a.target_type, a.target_id, a.operation, a.reason
       FROM audit_manageraction a
       JOIN auth_user u ON u.id = a.manager_id
       WHERE a.correlation_key = $1`,
      ["discount-fail-110504"],
    );
    expect(discountActions.rows).toEqual([
      {
        username: "manager-110504",
        target_type: "discount_code",
        target_id: String(discountId),
        operation: "update_discount_code",
        reason: "Discount edit",
      },
    ]);
    expect(
      (
        await client.query(
          "SELECT code, amount, version FROM wallet_discountcode WHERE id = $1",
          [discountId],
        )
      ).rows[0],
    ).toEqual({ code: "RETRY110504", amount: 55, version: 2 });
  } finally {
    await client
      .query(
        "DROP TRIGGER IF EXISTS fail_spec11_t05_config_audit_trigger ON audit_manageraction",
      )
      .catch(() => {});
    await client
      .query("DROP FUNCTION IF EXISTS fail_spec11_t05_config_audit()")
      .catch(() => {});
    await client
      .query(
        "DROP TRIGGER IF EXISTS fail_spec11_t05_discount_audit_trigger ON audit_manageraction",
      )
      .catch(() => {});
    await client
      .query("DROP FUNCTION IF EXISTS fail_spec11_t05_discount_audit()")
      .catch(() => {});
    await client
      .query(
        "DELETE FROM audit_manageraction WHERE correlation_key = ANY($1) OR correlation_key LIKE 'config-invalid-%' OR correlation_key = 'config-stale-110504'",
        [
          [
            "config-fail-110504",
            "discount-fail-110504",
          ],
        ],
      )
      .catch(() => {});
    if (discountId !== undefined) {
      await client
        .query(
          "DELETE FROM wallet_discountcode_offering_scope WHERE discountcode_id = $1",
          [discountId],
        )
        .catch(() => {});
      await client
        .query("DELETE FROM wallet_discountcode WHERE id = $1", [discountId])
        .catch(() => {});
    }
    if (original) {
      await client
        .query(
          `UPDATE access_configuration
           SET terms = $1, support_telegram = $2, support_email = $3,
               synthetic_data_terms = $4, synthetic_data_terms_version = $5,
               version = $6
           WHERE id = 1`,
          [
            original.terms,
            original.support_telegram,
            original.support_email,
            original.synthetic_data_terms,
            original.synthetic_data_terms_version,
            original.version,
          ],
        )
        .catch(() => {});
    }
    await client.end();
  }
}, 90_000);
