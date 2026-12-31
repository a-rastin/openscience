import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { readHarnessState } from "./state";

const root = fileURLToPath(new URL("../../", import.meta.url));
const python = join(root, ".venv/bin/python");
const runner = join(root, "tests/harness/outbox_runner.py");

export interface RunnerResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface RunningOutbox {
  child: ChildProcess;
  done: Promise<RunnerResult>;
}

export function startOutbox(args: string[]): RunningOutbox {
  const state = readHarnessState();
  const env = {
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
    OPENSCIENCE_CLOCK_FILE: state.clockFile,
    PYTHONUNBUFFERED: "1",
  };
  const child = spawn(python, [runner, ...args], { cwd: root, env });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => {
    stdout += chunk.toString();
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString();
  });
  const done = new Promise<RunnerResult>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
  });
  return { child, done };
}

export function runOutbox(args: string[]): Promise<RunnerResult> {
  return startOutbox(args).done;
}
