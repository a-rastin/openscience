import { expect, test } from "vitest";
import {
  cookieValue,
  createManagerAccount,
  fetchAdminPage,
  postAdminForm,
} from "../harness/admin";
import { totpCode } from "../harness/mfa";
import { readHarnessState } from "../harness/state";

test("Two named Managers sign in with MFA, get secure HttpOnly cookies, full access, and logout invalidates sessions", async () => {
  const state = readHarnessState();
  const now = "2026-10-01T12:00:00Z";
  const clock = await fetch(`${state.telegramApiBaseUrl}/__control/clock`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ now }),
  });
  expect(clock.status).toBe(200);
  const signIn = async (
    username: string,
    password: string,
    secret: string,
  ): Promise<{ sessionid: string; setCookies: string[] }> => {
    await createManagerAccount(username, password, secret);
    const loginPage = await fetchAdminPage(state, "/admin/login/");
    const passwordStep = await postAdminForm(
      state,
      "/admin/login/",
      undefined,
      loginPage,
      { username, password },
    );
    expect(passwordStep.status).toBe(302);
    expect(passwordStep.location).toContain("/admin/mfa/");
    const pendingSession = cookieValue(passwordStep.setCookies, "sessionid");
    const mfaPage = await fetchAdminPage(
      state,
      "/admin/mfa/",
      pendingSession,
    );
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
    return { sessionid, setCookies: verified.setCookies };
  };

  const first = await signIn(
    "named-manager-a-110103",
    "first manager password",
    "JBSWY3DPEHPK3PXP",
  );
  const sessionCookie = first.setCookies.find((cookie) =>
    cookie.startsWith("sessionid="),
  );
  expect(sessionCookie).toContain("Secure");
  expect(sessionCookie).toContain("HttpOnly");
  for (const path of [
    "/admin/",
    "/admin/access/customer/",
    "/admin/catalog/rate/",
    "/admin/revisions/revision/",
  ]) {
    expect(
      (await fetchAdminPage(state, path, first.sessionid)).status,
      path,
    ).toBe(200);
  }

  const second = await signIn(
    "named-manager-b-110103",
    "second manager password",
    "GEZDGNBVGY3TQOJQ",
  );
  for (const path of [
    "/admin/",
    "/admin/access/customer/",
    "/admin/catalog/rate/",
    "/admin/revisions/revision/",
  ]) {
    expect(
      (await fetchAdminPage(state, path, second.sessionid)).status,
      path,
    ).toBe(200);
  }

  const logoutPage = await fetchAdminPage(state, "/admin/login/");
  const logout = await postAdminForm(
    state,
    "/admin/logout/",
    first.sessionid,
    logoutPage,
    {},
  );
  expect([200, 302]).toContain(logout.status);
  expect(
    (await fetchAdminPage(state, "/admin/", first.sessionid)).status,
  ).toBe(302);
  expect(
    (await fetchAdminPage(state, "/admin/", second.sessionid)).status,
  ).toBe(200);
}, 30_000);
