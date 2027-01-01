import { expect } from "vitest";
import { sendRequest } from "./http";
import { runOutbox } from "./outbox";
import type { HarnessState } from "./state";

export interface AdminFormPage {
  status: number;
  html: string;
  csrfToken: string;
  csrfCookie: string;
  setCookies: string[];
  location: string;
}

export function cookieValue(setCookies: string[], name: string): string {
  for (const cookie of setCookies) {
    const pair = cookie.split(";")[0];
    if (pair.startsWith(`${name}=`)) return pair.slice(name.length + 1);
  }
  return "";
}

export function dashboardBaseUrl(state: HarnessState): string {
  return state.dashboardUrl ?? state.baseUrl;
}

export async function createManagerSession(username: string): Promise<string> {
  const result = await runOutbox(["manager-session", "--username", username]);
  expect(result.code, result.stderr).toBe(0);
  return (JSON.parse(result.stdout) as { sessionid: string }).sessionid;
}

export async function createManagerAccount(
  username: string,
  password: string,
  secret?: string,
): Promise<{ userId: number; secret: string }> {
  const args = [
    "manager-account",
    "--username",
    username,
    "--password",
    password,
  ];
  if (secret) args.push("--secret", secret);
  const result = await runOutbox(args);
  expect(result.code, result.stderr).toBe(0);
  const parsed = JSON.parse(result.stdout) as {
    user_id: number;
    secret: string;
  };
  return { userId: parsed.user_id, secret: parsed.secret };
}

export async function fetchAdminPage(
  state: HarnessState,
  path: string,
  sessionid?: string,
): Promise<AdminFormPage> {
  const response = await sendRequest(`${dashboardBaseUrl(state)}${path}`, {
    headers: sessionid ? { Cookie: `sessionid=${sessionid}` } : undefined,
  });
  const html = response.text();
  const csrfToken =
    html.match(/name="csrfmiddlewaretoken" value="([^"]+)"/)?.[1] ?? "";
  const csrfCookie =
    response.setCookies
      .map((cookie) => cookie.split(";")[0])
      .find((cookie) => cookie.startsWith("csrftoken="))
      ?.slice("csrftoken=".length) ?? "";
  return {
    status: response.status,
    html,
    csrfToken,
    csrfCookie,
    setCookies: response.setCookies,
    location: String(response.headers.location ?? ""),
  };
}

function sessionCookie(sessionid: string | undefined, page: AdminFormPage): string {
  return [
    sessionid ? `sessionid=${sessionid}` : "",
    page.csrfCookie ? `csrftoken=${page.csrfCookie}` : "",
  ]
    .filter(Boolean)
    .join("; ");
}

export async function postAdminForm(
  state: HarnessState,
  path: string,
  sessionid: string | undefined,
  page: AdminFormPage,
  fields: Record<string, string | string[]>,
): Promise<{
  status: number;
  html: string;
  location: string;
  setCookies: string[];
}> {
  const body = new URLSearchParams({ csrfmiddlewaretoken: page.csrfToken });
  for (const [name, value] of Object.entries(fields)) {
    const values = Array.isArray(value) ? value : [value];
    for (const item of values) body.append(name, item);
  }
  const response = await sendRequest(`${dashboardBaseUrl(state)}${path}`, {
    method: "POST",
    headers: {
      Cookie: sessionCookie(sessionid, page),
      "Content-Type": "application/x-www-form-urlencoded",
      Referer: `${dashboardBaseUrl(state)}${path}`,
    },
    body: body.toString(),
  });
  return {
    status: response.status,
    html: response.text(),
    location: String(response.headers.location ?? ""),
    setCookies: response.setCookies,
  };
}

export async function postAdminMultipart(
  state: HarnessState,
  path: string,
  sessionid: string | undefined,
  page: AdminFormPage,
  fields: Record<string, string>,
  upload: { field: string; name: string; content: Buffer },
): Promise<{ status: number; html: string }> {
  const boundary = `----openscience-test-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const parts: Buffer[] = [];
  const appendField = (name: string, value: string) => {
    parts.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`,
      ),
    );
  };
  appendField("csrfmiddlewaretoken", page.csrfToken);
  for (const [name, value] of Object.entries(fields)) appendField(name, value);
  parts.push(
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="${upload.field}"; filename="${upload.name.replace(/"/g, "")}"\r\nContent-Type: application/zip\r\n\r\n`,
    ),
    upload.content,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  );
  const response = await sendRequest(`${dashboardBaseUrl(state)}${path}`, {
    method: "POST",
    headers: {
      Cookie: sessionCookie(sessionid, page),
      "Content-Type": `multipart/form-data; boundary=${boundary}`,
      Referer: `${dashboardBaseUrl(state)}${path}`,
    },
    body: Buffer.concat(parts),
  });
  return { status: response.status, html: response.text() };
}
