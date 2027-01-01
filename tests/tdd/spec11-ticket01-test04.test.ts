import pg from "pg";
import { expect, test } from "vitest";
import {
  cookieValue,
  createManagerAccount,
  fetchAdminPage,
  postAdminForm,
} from "../harness/admin";
import { sendRequest } from "../harness/http";
import { totpCode } from "../harness/mfa";
import { readHarnessState } from "../harness/state";

test("Forged writes without valid CSRF fail and valid submissions derive the actor from the session", async () => {
  const state = readHarnessState();
  const now = "2026-10-01T12:00:00Z";
  await fetch(`${state.telegramApiBaseUrl}/__control/clock`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ now }),
  });
  const username = "csrf-manager-a-110104";
  const password = "actor manager password";
  const secret = "JBSWY3DPEHPK3PXP";
  const { userId } = await createManagerAccount(username, password, secret);
  const other = await createManagerAccount(
    "csrf-manager-b-110104",
    "other manager password",
    "GEZDGNBVGY3TQOJQ",
  );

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
  const sessionid =
    cookieValue(verified.setCookies, "sessionid") || pendingSession;

  const client = new pg.Client({ ...state.database });
  await client.connect();
  try {
    const customerId = (
      await client.query(
        `INSERT INTO access_customer (telegram_id, display_name)
         VALUES (110104, 'مشتری ۱۱۰۱۰۴') RETURNING id::int AS id`,
      )
    ).rows[0].id as number;
    const adjustPath = `/admin/access/customer/${customerId}/adjust-wallet/`;
    const fields = {
      operation: "credit",
      amount: "100",
      reason: "بازگشت اعتبار",
      expected_version: "0",
      correlation_key: "csrf-key-110104",
    };
    const forgedBody = new URLSearchParams(fields).toString();
    const forged = await sendRequest(`${state.dashboardUrl}${adjustPath}`, {
      method: "POST",
      headers: {
        Cookie: `sessionid=${sessionid}`,
        "Content-Type": "application/x-www-form-urlencoded",
        Referer: `${state.dashboardUrl}${adjustPath}`,
      },
      body: forgedBody,
    });
    expect(forged.status).toBe(403);
    const invalidBody = new URLSearchParams({
      csrfmiddlewaretoken: "forged",
      ...fields,
    }).toString();
    const invalid = await sendRequest(`${state.dashboardUrl}${adjustPath}`, {
      method: "POST",
      headers: {
        Cookie: `sessionid=${sessionid}`,
        "Content-Type": "application/x-www-form-urlencoded",
        Referer: `${state.dashboardUrl}${adjustPath}`,
      },
      body: invalidBody,
    });
    expect(invalid.status).toBe(403);
    const before = await client.query(
      "SELECT wallet_version FROM access_customer WHERE id = $1",
      [customerId],
    );
    expect(before.rows[0].wallet_version).toBe(0);
    expect(
      (
        await client.query(
          "SELECT COUNT(*)::int AS count FROM audit_manageraction WHERE operation = 'adjust_wallet'",
        )
      ).rows[0].count,
    ).toBe(0);

    const page = await fetchAdminPage(state, adjustPath, sessionid);
    expect(page.status).toBe(200);
    const accepted = await postAdminForm(
      state,
      adjustPath,
      sessionid,
      page,
      {
        ...fields,
        manager_id: String(other.userId),
        actor: "csrf-manager-b-110104",
        manager: "csrf-manager-b-110104",
      },
    );
    expect(accepted.status).toBe(302);
    const audit = await client.query(
      `SELECT manager_id::int AS manager_id, target_type, target_id,
              correlation_key
       FROM audit_manageraction WHERE operation = 'adjust_wallet'`,
    );
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0].manager_id).toBe(userId);
    expect(audit.rows[0].manager_id).not.toBe(other.userId);
    expect(audit.rows[0].target_type).toBe("customer");
    expect(audit.rows[0].target_id).toBe(String(customerId));
  } finally {
    await client.end();
  }
}, 30_000);
