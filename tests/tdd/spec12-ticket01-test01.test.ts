import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { sendRequest } from "../harness/http";
import { readHarnessState } from "../harness/state";

const root = fileURLToPath(new URL("../../", import.meta.url));

test("Fresh deployment exposes only the dashboard and static assets over HTTPS and blocks the private bot interface", async () => {
  const compose = readFileSync(join(root, "compose.yaml"), "utf8");
  for (const service of [
    "caddy",
    "django",
    "poller",
    "dispatcher",
    "worker",
    "postgres",
    "valkey",
  ]) {
    expect(compose).toMatch(new RegExp(`^  ${service}:\\s*$`, "m"));
  }
  const caddyfile = readFileSync(join(root, "Caddyfile"), "utf8");
  expect(caddyfile).toMatch(/handle \/admin\/\*/);
  expect(caddyfile).toMatch(/handle \/static\/\*/);
  expect(caddyfile).toMatch(/respond 404/);
  expect(caddyfile).not.toContain("file_server");
  expect(caddyfile).not.toContain("/private");

  const state = readHarnessState();
  const dashboardUrl = state.dashboardUrl!;
  const privateThroughDashboard = await sendRequest(
    `${dashboardUrl}/private/v1/updates/`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ kind: "message", text: "/start" }),
    },
  );
  expect(privateThroughDashboard.status).toBe(404);
  expect(privateThroughDashboard.text()).not.toContain("private_bot");

  const staticAsset = await sendRequest(
    `${dashboardUrl}/static/admin/css/base.css`,
  );
  expect(staticAsset.status).toBe(200);
  expect(staticAsset.text().length).toBeGreaterThan(0);
}, 30_000);
