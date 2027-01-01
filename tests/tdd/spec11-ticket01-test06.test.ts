import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { sendRequest } from "../harness/http";
import { readHarnessState } from "../harness/state";

test("Caddy exposes only the dashboard over public HTTPS and blocks the private bot interface and files", async () => {
  const state = readHarnessState();
  expect(state.dashboardUrl).toMatch(/^https:\/\//);
  const dashboardUrl = state.dashboardUrl!;

  const login = await sendRequest(`${dashboardUrl}/admin/login/`);
  expect(login.status).toBe(200);
  expect(login.text()).toContain('name="csrfmiddlewaretoken"');

  const privateThroughCaddy = await sendRequest(
    `${dashboardUrl}/private/v1/updates/`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ kind: "message", text: "/start" }),
    },
  );
  expect(privateThroughCaddy.status).toBe(404);
  const privateDirect = await sendRequest(`${state.baseUrl}/private/v1/updates/`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ kind: "message", text: "/start" }),
  });
  expect(privateDirect.status).toBe(401);

  mkdirSync(state.privateDocumentRoot, { recursive: true });
  writeFileSync(
    join(state.privateDocumentRoot, "private-secret-110106.zip"),
    "private bytes",
  );
  for (const path of [
    "/private-documents/private-secret-110106.zip",
    "/media/private-secret-110106.zip",
    "/private/v1/updates/",
    "/static/../private-documents/private-secret-110106.zip",
  ]) {
    const response = await sendRequest(`${dashboardUrl}${path}`);
    expect(response.status, path).toBe(404);
    expect(response.text()).not.toContain("private bytes");
  }
}, 30_000);
