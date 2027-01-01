import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

const root = fileURLToPath(new URL("../../", import.meta.url));

function serviceBlock(compose: string, name: string): string {
  const match = compose.match(
    new RegExp(`^  ${name}:\\n((?:    .*\\n|\\n)*)`, "m"),
  );
  expect(match, name).toBeTruthy();
  return match![1];
}

test("Compose starts the full stack with one isolated poller, aiogram in the poller image and a separate DRF credential", async () => {
  const compose = readFileSync(join(root, "compose.yaml"), "utf8");
  const names = [
    ...compose.matchAll(/^  ([a-z0-9_-]+):\s*$/gm),
  ].map((match) => match[1]);
  expect(names).toEqual(
    expect.arrayContaining([
      "caddy",
      "django",
      "poller",
      "dispatcher",
      "worker",
      "postgres",
      "valkey",
    ]),
  );
  expect(compose.match(/^  poller:\s*$/gm)).toHaveLength(1);
  expect(compose).not.toMatch(/replicas:/);

  const dockerfile = readFileSync(join(root, "Dockerfile"), "utf8");
  expect(dockerfile).toContain("uv sync --frozen --no-dev");
  const pyproject = readFileSync(join(root, "pyproject.toml"), "utf8");
  const dependencies = pyproject.split("[dependency-groups]")[0];
  expect(dependencies).toMatch(/["']aiogram/);

  const poller = serviceBlock(compose, "poller");
  expect(poller).toContain("TELEGRAM_BOT_TOKEN");
  expect(poller).toContain("BOT_API_TOKEN");
  expect(poller).toContain("BOT_API_BASE_URL");
  expect(compose).not.toMatch(/BOT_API_TOKEN:\s*\$\{TELEGRAM_BOT_TOKEN/);
  expect(poller).not.toMatch(/DB_/);
  expect(poller).not.toContain("PRIVATE_DOCUMENT");
  expect(poller).not.toContain("private_documents");
  expect(poller).not.toContain("postgres");
  expect(poller).not.toContain("valkey");

  for (const name of ["caddy", "dispatcher", "postgres", "valkey"]) {
    const block = serviceBlock(compose, name);
    expect(block, name).not.toContain("TELEGRAM_BOT_TOKEN");
    expect(block, name).not.toContain("BOT_API_TOKEN");
  }

  const state = readHarnessState();
  const rejected = await fetch(`${state.baseUrl}/private/v1/updates/`, {
    method: "POST",
    headers: {
      Authorization: "Bearer invalid-credential",
      "Content-Type": "application/json",
      "X-Telegram-Sender-Id": "120102",
    },
    body: JSON.stringify({ kind: "message", text: "/start" }),
  });
  expect(rejected.status).toBe(401);
}, 30_000);
