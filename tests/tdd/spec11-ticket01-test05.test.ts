import { readFileSync } from "node:fs";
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

test("Successful sign-in is audited to the Manager with time, target, operation and correlation key without secrets or tokens", async () => {
  const state = readHarnessState();
  const now = "2026-10-01T12:00:00Z";
  await fetch(`${state.telegramApiBaseUrl}/__control/clock`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ now }),
  });
  const username = "audit-manager-110105";
  const password = "unique-password-110105";
  const secret = "JBSWY3DPEHPK3PXP";
  const code = totpCode(secret, Date.parse(now));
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
    { code },
  );
  expect(verified.status).toBe(302);
  const sessionid =
    cookieValue(verified.setCookies, "sessionid") || pendingSession;

  const client = new pg.Client({ ...state.database });
  await client.connect();
  try {
    const actions = await client.query(
      `SELECT manager_id::int AS manager_id, target_type, target_id, operation,
              correlation_key, reason, created_at, "before", "after"
       FROM audit_manageraction WHERE operation = 'manager_sign_in'`,
    );
    expect(actions.rows).toHaveLength(1);
    const action = actions.rows[0];
    expect(action.manager_id).toBe(userId);
    expect(action.target_type).toBe("manager");
    expect(action.target_id).toBe(String(userId));
    expect(action.created_at).not.toBeNull();
    expect(action.correlation_key).toBeTruthy();
    const serialized = JSON.stringify(action);
    for (const forbidden of [password, secret, code, sessionid]) {
      expect(serialized).not.toContain(forbidden);
    }
    const history = await fetchAdminPage(
      state,
      "/admin/audit/manageraction/",
      sessionid,
    );
    expect(history.status).toBe(200);
    expect(history.html).toContain(username);
    expect(history.html).toContain("manager_sign_in");
    expect(history.html).toContain(action.correlation_key);
    for (const forbidden of [password, secret, code, sessionid]) {
      expect(history.html).not.toContain(forbidden);
    }
    const log = readFileSync(state.logFile, "utf8");
    for (const forbidden of [password, secret, code, sessionid]) {
      expect(log).not.toContain(forbidden);
    }
  } finally {
    await client.end();
  }
}, 30_000);
