import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect } from "vitest";
import { readHarnessState } from "./state";

export function command(program: string, args: string[], options: Parameters<typeof spawnSync>[2] = {}) {
  return spawnSync(program, args, { ...options, maxBuffer: 16 * 1024 * 1024 }) as SpawnSyncReturns<Buffer>;
}

export function succeeded(result: SpawnSyncReturns<Buffer>) {
  expect(result.status, String(result.stderr || result.error || "")).toBe(0);
  return result.stdout;
}

export function recoveryFixture() {
  const directory = mkdtempSync(join(tmpdir(), "openscience-backup-"));
  const home = join(directory, "keyring");
  const store = join(directory, "store");
  mkdirSync(home, { mode: 0o700 });
  mkdirSync(store, { mode: 0o700 });
  const gpg = (...args: string[]) => command("gpg", ["--homedir", home, "--batch", ...args]);
  succeeded(gpg("--pinentry-mode", "loopback", "--passphrase", "", "--quick-generate-key",
    "backup-test@example.invalid", "default", "default", "never"));
  return {
    directory, home, store,
    cleanup() {
      command("gpgconf", ["--homedir", home, "--kill", "gpg-agent"]);
      rmSync(directory, { recursive: true, force: true });
    },
    encrypt(path: string) {
      return succeeded(gpg("--trust-model", "always", "--recipient", "backup-test@example.invalid", "--encrypt", "--output", "-", path));
    },
    receiver(args: string[], input?: Buffer) {
      return command(".venv/bin/python", ["deploy/backup.py", "--store", store, "--keyring", home, ...args], { input });
    },
  };
}

export function databaseDump() {
  const { database } = readHarnessState();
  return succeeded(command("pg_dump", ["-Fc", "-h", database.host, "-p", String(database.port),
    "-U", database.user, database.name], { env: { ...process.env, PGPASSWORD: database.password } }));
}

export function encryptedSet(fixture: ReturnType<typeof recoveryFixture>, cutoff: string, options: {
  invalidChecksum?: boolean;
  missingCaddyfile?: boolean;
} = {}) {
  const dump = join(fixture.directory, "database.dump");
  const path = join(fixture.directory, "set.zip");
  writeFileSync(dump, databaseDump());
  succeeded(command(".venv/bin/python", ["-c", `
import hashlib, json, sys, zipfile
from pathlib import Path
path, dump, cutoff, invalid, missing = sys.argv[1:]
files = {"database.dump": Path(dump).read_bytes(), "config/deployment.env": b"synthetic config",
    "config/compose.yaml": b"services: {}", "config/compose.resolved.json": b"{}",
    "config/Dockerfile": b"FROM scratch"}
if missing != "true":
    files["config/Caddyfile"] = b"synthetic proxy config"
with zipfile.ZipFile(path, "w") as archive:
    for name, data in files.items():
        archive.writestr(name, data)
    digests = {name: hashlib.sha256(data).hexdigest() for name, data in files.items()}
    if invalid == "true":
        digests["config/deployment.env"] = "0" * 64
    archive.writestr("manifest.json", json.dumps({"cutoff": cutoff, "release": "test-release", "files": digests}))
`, path, dump, cutoff, String(options.invalidChecksum ?? false), String(options.missingCaddyfile ?? false)]));
  return fixture.encrypt(path);
}

export function deploymentEnvironment(documentRoot: string) {
  const state = readHarnessState();
  return {
    ...process.env,
    DJANGO_SETTINGS_MODULE: "openscience.settings",
    OPENSCIENCE_ENV: "test",
    SECRET_KEY: state.secretKey,
    BOT_API_TOKEN: state.botApiToken,
    TELEGRAM_BOT_TOKEN: state.telegramBotToken,
    TELEGRAM_BOT_USERNAME: state.telegramBotUsername,
    PRIVATE_DOCUMENT_ROOT: documentRoot,
    DB_NAME: state.database.name,
    DB_USER: state.database.user,
    DB_PASSWORD: state.database.password,
    DB_HOST: state.database.host,
    DB_PORT: String(state.database.port),
    PGPASSWORD: state.database.password,
  };
}

export function offHostClient(fixture: ReturnType<typeof recoveryFixture>) {
  const bin = join(fixture.directory, "bin");
  const client = join(fixture.directory, "client");
  mkdirSync(bin, { mode: 0o700 });
  mkdirSync(client, { mode: 0o700 });
  succeeded(command("gpg", ["--homedir", fixture.home, "--batch", "--output", join(client, "recipient.gpg"),
    "--export", "backup-test@example.invalid"]));
  writeFileSync(join(client, "ssh_config"), "# Test SSH adapter\n");
  writeFileSync(join(bin, "ssh"), `#!/bin/bash
set -euo pipefail
tee "$TEST_RECOVERY_WIRE" | .venv/bin/python deploy/backup.py --store "$TEST_RECOVERY_STORE" --keyring "$TEST_RECOVERY_KEYRING" "\${@: -1}"
`, { mode: 0o700 });
  return { bin, client, env: {
    PATH: `${bin}:${process.env.PATH}`,
    TEST_RECOVERY_STORE: fixture.store,
    TEST_RECOVERY_KEYRING: fixture.home,
    TEST_RECOVERY_WIRE: join(fixture.directory, "wire.gpg"),
  } };
}
