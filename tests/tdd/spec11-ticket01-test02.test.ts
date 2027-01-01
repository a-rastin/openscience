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

test("MFA throttling locks at the limit, recovers after the delay, and expired sessions are rejected", async () => {
  const state = readHarnessState();
  const username = "manager-110102";
  const password = "manager password 102";
  const secret = "JBSWY3DPEHPK3PXP";
  const setClock = async (now: string | null) => {
    const response = await fetch(
      `${state.telegramApiBaseUrl}/__control/clock`,
      {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ now }),
      },
    );
    expect(response.status).toBe(200);
  };
  await setClock("2026-10-01T12:00:00Z");
  await createManagerAccount(username, password, secret);

  const loginPage = await fetchAdminPage(state, "/admin/login/");
  const login = await postAdminForm(
    state,
    "/admin/login/",
    undefined,
    loginPage,
    { username, password },
  );
  expect(login.status).toBe(302);
  const pendingSession = cookieValue(login.setCookies, "sessionid");
  const mfaPage = await fetchAdminPage(state, "/admin/mfa/", pendingSession);
  expect(mfaPage.status).toBe(200);

  const first = await postAdminForm(
    state,
    "/admin/mfa/",
    pendingSession,
    mfaPage,
    { code: "111111" },
  );
  const second = await postAdminForm(
    state,
    "/admin/mfa/",
    pendingSession,
    mfaPage,
    { code: "222222" },
  );
  const third = await postAdminForm(
    state,
    "/admin/mfa/",
    pendingSession,
    mfaPage,
    { code: "333333" },
  );
  expect(first.status).toBe(403);
  expect(second.status).toBe(403);
  expect(third.status).toBe(429);
  const locked = await postAdminForm(
    state,
    "/admin/mfa/",
    pendingSession,
    mfaPage,
    { code: totpCode(secret, Date.parse("2026-10-01T12:00:00Z")) },
  );
  expect(locked.status).toBe(429);
  expect(
    (await fetchAdminPage(state, "/admin/", pendingSession)).status,
  ).toBe(302);

  await setClock("2026-10-01T12:02:01Z");
  const recovered = await postAdminForm(
    state,
    "/admin/mfa/",
    pendingSession,
    mfaPage,
    { code: totpCode(secret, Date.parse("2026-10-01T12:02:01Z")) },
  );
  expect(recovered.status).toBe(302);
  const sessionid =
    cookieValue(recovered.setCookies, "sessionid") || pendingSession;
  expect((await fetchAdminPage(state, "/admin/", sessionid)).status).toBe(200);

  const client = new pg.Client({ ...state.database });
  await client.connect();
  try {
    await client.query(
      "UPDATE django_session SET expire_date = NOW() - INTERVAL '1 minute' WHERE session_key = $1",
      [sessionid],
    );
    expect((await fetchAdminPage(state, "/admin/", sessionid)).status).toBe(302);
    expect(
      (await fetchAdminPage(state, "/admin/access/customer/", sessionid)).status,
    ).toBe(302);
  } finally {
    await client.end();
  }
}, 30_000);
