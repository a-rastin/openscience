import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

const root = fileURLToPath(new URL("../../", import.meta.url));

function readEnv(path: string): Record<string, string> {
  const values: Record<string, string> = {};
  for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
    const stripped = line.trim();
    if (!stripped || stripped.startsWith("#")) continue;
    const index = stripped.indexOf("=");
    values[stripped.slice(0, index).trim()] = stripped
      .slice(index + 1)
      .trim();
  }
  return values;
}

test("Test and production deployments use distinct tokens, channels, databases, queues and storage with synthetic test markers", async () => {
  const production = readEnv(join(root, "deploy", "production.env.example"));
  const testEnv = readEnv(join(root, "deploy", "test.env.example"));
  expect(production.OPENSCIENCE_ENV).toBe("production");
  expect(testEnv.OPENSCIENCE_ENV).toBe("test");
  for (const key of [
    "COMPOSE_PROJECT_NAME",
    "SECRET_KEY",
    "BOT_API_TOKEN",
    "TELEGRAM_BOT_TOKEN",
    "PUBLIC_CHANNEL_ID",
    "PUBLIC_CHANNEL_JOIN_URL",
    "PRIVATE_CHANNEL_ID",
    "STAFF_CHANNEL_ID",
    "DB_NAME",
    "DB_USER",
    "DB_PASSWORD",
    "VALKEY_DB",
  ]) {
    expect(production[key], key).toBeTruthy();
    expect(testEnv[key], key).toBeTruthy();
    expect(production[key], key).not.toBe(testEnv[key]);
  }
  for (const key of [
    "SECRET_KEY",
    "BOT_API_TOKEN",
    "TELEGRAM_BOT_TOKEN",
    "DB_PASSWORD",
  ]) {
    expect(production[key]).toContain("replace-with-production");
    expect(testEnv[key]).toContain("synthetic");
    expect(testEnv[key]).toContain("test");
  }
  expect(testEnv.DASHBOARD_HOST).toMatch(/\.invalid$/);
  expect(testEnv.SUPPORT_EMAIL).toMatch(/\.invalid$/);

  const compose = readFileSync(join(root, "compose.yaml"), "utf8");
  expect(compose).toContain("openscience.environment: ${OPENSCIENCE_ENV");
  expect(compose).toContain("redis://valkey:6379/${VALKEY_DB");
  for (const volume of ["postgres_data", "private_documents"]) {
    expect(compose).toMatch(
      new RegExp(
        `^  ${volume}:\\n    name: \\$\\{COMPOSE_PROJECT_NAME[^}]+\\}_${volume}$`,
        "m",
      ),
    );
  }

  const gitignore = readFileSync(join(root, ".gitignore"), "utf8");
  expect(gitignore).toContain(".env");
  expect(gitignore).toContain("deploy/*.env");
  expect(gitignore).toContain("!deploy/*.env.example");
  const dockerignore = readFileSync(join(root, ".dockerignore"), "utf8");
  expect(dockerignore).toContain(".env");
  expect(dockerignore).toMatch(/^deploy$/m);
  expect(dockerignore).toMatch(/^\.git$/m);
  expect(dockerignore).toMatch(/^tests$/m);

  const state = readHarnessState();
  expect(state.botApiToken).not.toBe(production.BOT_API_TOKEN);
  expect(state.telegramBotToken).not.toBe(production.TELEGRAM_BOT_TOKEN);
  expect(state.botApiToken).not.toBe(state.telegramBotToken);
  expect(state.database.name).toContain("test");
}, 30_000);
