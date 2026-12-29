import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, existsSync, mkdtempSync, openSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { harnessStatePath, type HarnessState } from "./state";

const root = fileURLToPath(new URL("../../", import.meta.url));
const python = join(root, ".venv/bin/python");

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (typeof address === "string" || address === null) {
        reject(new Error("could not determine free port"));
        return;
      }
      const { port } = address;
      server.close((error) => (error ? reject(error) : resolve(port)));
    });
  });
}

async function waitForPostgres(connection: pg.ClientConfig): Promise<void> {
  const deadline = Date.now() + 30_000;
  let lastError: unknown;
  while (Date.now() < deadline) {
    const client = new pg.Client(connection);
    try {
      await client.connect();
      await client.end();
      return;
    } catch (error) {
      lastError = error;
      await client.end().catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
  throw new Error(`PostgreSQL did not become ready: ${String(lastError)}`);
}

async function waitForServer(baseUrl: string, server: ChildProcess, logFile: string): Promise<void> {
  const deadline = Date.now() + 30_000;
  let lastError: unknown;
  while (Date.now() < deadline) {
    if (server.exitCode !== null) {
      throw new Error(`Django exited with ${server.exitCode}. See ${logFile}`);
    }
    try {
      await fetch(baseUrl);
      return;
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
  throw new Error(`Django did not become ready: ${String(lastError)}. See ${logFile}`);
}

function stopServer(server: ChildProcess | undefined): Promise<void> {
  if (!server || server.exitCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      server.kill("SIGKILL");
      resolve();
    }, 5_000);
    server.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
    server.kill("SIGTERM");
  });
}

function removeContainer(name: string | undefined): void {
  if (!name) return;
  spawnSync("docker", ["rm", "-f", name], { stdio: "ignore" });
}

export default async function setup(): Promise<() => Promise<void>> {
  if (!existsSync(python)) {
    throw new Error(`Missing ${python}; run uv sync first`);
  }

  const tempDir = mkdtempSync(join(tmpdir(), "openscience-harness-"));
  const logFile = join(tempDir, "django.log");
  const suffix = `${process.pid}-${randomBytes(4).toString("hex")}`;
  const containerName = `openscience-test-pg-${suffix}`;
  const database = {
    host: "127.0.0.1",
    port: await freePort(),
    name: "openscience_test",
    user: "openscience",
    password: randomBytes(16).toString("hex"),
  };
  const botApiToken = randomBytes(24).toString("hex");
  const telegramBotToken = randomBytes(24).toString("hex");
  let server: ChildProcess | undefined;

  const teardown = async () => {
    await stopServer(server);
    removeContainer(containerName);
    try {
      unlinkSync(harnessStatePath());
    } catch {}
    rmSync(tempDir, { recursive: true, force: true });
  };

  try {
    const run = spawnSync(
      "docker",
      [
        "run",
        "--rm",
        "--pull=never",
        "-d",
        "--name",
        containerName,
        "-e",
        `POSTGRES_USER=${database.user}`,
        "-e",
        `POSTGRES_PASSWORD=${database.password}`,
        "-e",
        `POSTGRES_DB=${database.name}`,
        "-p",
        `127.0.0.1:${database.port}:5432`,
        "postgres:17",
      ],
      { encoding: "utf8" },
    );
    if (run.status !== 0) {
      throw new Error(`Failed to start PostgreSQL: ${run.stderr}`);
    }

    const connection = {
      host: database.host,
      port: database.port,
      database: database.name,
      user: database.user,
      password: database.password,
    };
    await waitForPostgres(connection);

    const serverBaseUrl = `http://127.0.0.1:${await freePort()}`;
    const env = {
      ...process.env,
      DEBUG: "False",
      ALLOWED_HOSTS: "127.0.0.1",
      SECRET_KEY: randomBytes(32).toString("hex"),
      BOT_API_TOKEN: botApiToken,
      TELEGRAM_BOT_TOKEN: telegramBotToken,
      DB_NAME: database.name,
      DB_USER: database.user,
      DB_PASSWORD: database.password,
      DB_HOST: database.host,
      DB_PORT: String(database.port),
      PYTHONUNBUFFERED: "1",
    };

    const migrate = spawnSync(python, ["manage.py", "migrate", "--noinput"], {
      cwd: root,
      env,
      encoding: "utf8",
    });
    if (migrate.status !== 0) {
      throw new Error(`Django migrate failed:\n${migrate.stdout}\n${migrate.stderr}`);
    }

    const logFd = openSync(logFile, "a");
    server = spawn(
      python,
      ["manage.py", "runserver", new URL(serverBaseUrl).host, "--noreload"],
      { cwd: root, env, stdio: ["ignore", logFd, logFd] },
    );
    closeSync(logFd);

    await waitForServer(serverBaseUrl, server, logFile);

    const state: HarnessState = {
      baseUrl: serverBaseUrl,
      botApiToken,
      telegramBotToken,
      database,
      logFile,
    };
    writeFileSync(harnessStatePath(), JSON.stringify(state, null, 2));

    return teardown;
  } catch (error) {
    await teardown();
    throw error;
  }
}
