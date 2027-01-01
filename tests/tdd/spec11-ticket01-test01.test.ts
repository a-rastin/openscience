import { expect, test } from "vitest";
import {
  cookieValue,
  createManagerAccount,
  fetchAdminPage,
  postAdminForm,
} from "../harness/admin";
import { readHarnessState } from "../harness/state";

test("Password-only sign-in cannot open a protected dashboard page before MFA", async () => {
  const state = readHarnessState();
  const now = "2026-10-01T12:00:00Z";
  const clock = await fetch(`${state.telegramApiBaseUrl}/__control/clock`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ now }),
  });
  expect(clock.status).toBe(200);
  const username = "manager-110101";
  const password = "correct horse battery staple";
  const { secret } = await createManagerAccount(username, password);
  expect(secret).toBeTruthy();

  expect(
    (await fetchAdminPage(state, "/admin/")).status,
  ).toBe(302);

  const loginPage = await fetchAdminPage(state, "/admin/login/");
  expect(loginPage.status).toBe(200);
  const login = await postAdminForm(
    state,
    "/admin/login/",
    undefined,
    loginPage,
    { username, password },
  );
  expect(login.status).toBe(302);
  expect(login.location).toContain("/admin/mfa/");
  const pendingSession = cookieValue(login.setCookies, "sessionid");
  expect(pendingSession).toBeTruthy();

  const blockedDashboard = await fetchAdminPage(
    state,
    "/admin/",
    pendingSession,
  );
  expect(blockedDashboard.status).toBe(302);
  const blockedAction = await fetchAdminPage(
    state,
    "/admin/access/customer/",
    pendingSession,
  );
  expect(blockedAction.status).toBe(302);

  const mfaPage = await fetchAdminPage(state, "/admin/mfa/", pendingSession);
  expect(mfaPage.status).toBe(200);
  expect(mfaPage.html).toContain('name="code"');

  const missing = await postAdminForm(
    state,
    "/admin/mfa/",
    pendingSession,
    mfaPage,
    {},
  );
  expect([400, 403]).toContain(missing.status);
  const invalid = await postAdminForm(
    state,
    "/admin/mfa/",
    pendingSession,
    mfaPage,
    { code: "000000" },
  );
  expect([400, 403]).toContain(invalid.status);
  expect(
    (await fetchAdminPage(state, "/admin/", pendingSession)).status,
  ).toBe(302);

  const verified = await postAdminForm(
    state,
    "/admin/mfa/",
    pendingSession,
    mfaPage,
    { code: "674694" },
  );
  expect(verified.status).toBe(302);
  const sessionid =
    cookieValue(verified.setCookies, "sessionid") || pendingSession;
  const dashboard = await fetchAdminPage(state, "/admin/", sessionid);
  expect(dashboard.status).toBe(200);
}, 30_000);
