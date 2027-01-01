import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { HarnessState } from "./state";

const root = fileURLToPath(new URL("../../", import.meta.url));
const python = join(root, ".venv/bin/python");

export interface PreflightResult {
  code: number;
  stdout: string;
  stderr: string;
  output: string;
}

export function runPreflight(
  state: HarnessState,
  overrides: Record<string, string | undefined> = {},
): PreflightResult {
  const env: Record<string, string | undefined> = {
    ...process.env,
    DEBUG: "False",
    ALLOWED_HOSTS: "127.0.0.1",
    SECRET_KEY: state.secretKey,
    BOT_API_TOKEN: state.botApiToken,
    TELEGRAM_BOT_TOKEN: state.telegramBotToken,
    TELEGRAM_BOT_USERNAME: state.telegramBotUsername,
    TELEGRAM_API_BASE_URL: state.telegramApiBaseUrl,
    PUBLIC_CHANNEL_ID: state.publicChannelId,
    PUBLIC_CHANNEL_JOIN_URL: state.publicChannelJoinUrl,
    STAFF_CHANNEL_ID: state.staffChannelId,
    PRIVATE_CHANNEL_ID: state.staffChannelId,
    PRIVATE_DOCUMENT_ROOT: state.privateDocumentRoot,
    DB_NAME: state.database.name,
    DB_USER: state.database.user,
    DB_PASSWORD: state.database.password,
    DB_HOST: state.database.host,
    DB_PORT: String(state.database.port),
    SUPPORT_TELEGRAM_CONTACT: "@harness_support",
    SUPPORT_EMAIL: "support@example.invalid",
    PRIVATE_CHANNEL_ACCESS_REVIEW:
      "Staff review recorded for harness: private channel limited to bot and authorized staff",
    PYTHONUNBUFFERED: "1",
    ...overrides,
  };
  delete env.DJANGO_SETTINGS_MODULE;
  delete env.WALLET_REDEMPTION_ACTION;
  delete env.WALLET_ADAPTER_STATE_FILE;
  delete env.OPENSCIENCE_CLOCK_FILE;
  const result = spawnSync(python, ["manage.py", "preflight"], {
    cwd: root,
    env,
    encoding: "utf8",
  });
  const stdout = result.stdout ?? "";
  const stderr = result.stderr ?? "";
  return {
    code: result.status ?? 1,
    stdout,
    stderr,
    output: `${stdout}${stderr}`,
  };
}
