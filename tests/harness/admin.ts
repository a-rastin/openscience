import { expect } from "vitest";
import { runOutbox } from "./outbox";
import type { HarnessState } from "./state";

export interface AdminFormPage {
  status: number;
  html: string;
  csrfToken: string;
  csrfCookie: string;
}

export async function createManagerSession(username: string): Promise<string> {
  const result = await runOutbox(["manager-session", "--username", username]);
  expect(result.code, result.stderr).toBe(0);
  return (JSON.parse(result.stdout) as { sessionid: string }).sessionid;
}

export async function fetchAdminPage(
  state: HarnessState,
  path: string,
  sessionid?: string,
): Promise<AdminFormPage> {
  const response = await fetch(`${state.baseUrl}${path}`, {
    headers: sessionid ? { Cookie: `sessionid=${sessionid}` } : undefined,
    redirect: "manual",
  });
  const html = await response.text();
  const csrfToken =
    html.match(/name="csrfmiddlewaretoken" value="([^"]+)"/)?.[1] ?? "";
  const setCookies =
    typeof response.headers.getSetCookie === "function"
      ? response.headers.getSetCookie()
      : [];
  const csrfCookie =
    setCookies
      .map((cookie) => cookie.split(";")[0])
      .find((cookie) => cookie.startsWith("csrftoken="))
      ?.slice("csrftoken=".length) ?? "";
  return { status: response.status, html, csrfToken, csrfCookie };
}

export async function postAdminForm(
  state: HarnessState,
  path: string,
  sessionid: string | undefined,
  page: AdminFormPage,
  fields: Record<string, string | string[]>,
): Promise<{ status: number; html: string }> {
  const cookie = [
    sessionid ? `sessionid=${sessionid}` : "",
    page.csrfCookie ? `csrftoken=${page.csrfCookie}` : "",
  ]
    .filter(Boolean)
    .join("; ");
  const body = new URLSearchParams({ csrfmiddlewaretoken: page.csrfToken });
  for (const [name, value] of Object.entries(fields)) {
    const values = Array.isArray(value) ? value : [value];
    for (const item of values) body.append(name, item);
  }
  const response = await fetch(`${state.baseUrl}${path}`, {
    method: "POST",
    redirect: "manual",
    headers: {
      Cookie: cookie,
      "Content-Type": "application/x-www-form-urlencoded",
      Referer: `${state.baseUrl}${path}`,
    },
    body,
  });
  return { status: response.status, html: await response.text() };
}
