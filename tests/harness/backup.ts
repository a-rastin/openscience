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
} = {}) {
  const dump = join(fixture.directory, "database.dump");
  const path = join(fixture.directory, "set.zip");
  writeFileSync(dump, databaseDump());
  succeeded(command(".venv/bin/python", ["-c", `
import hashlib, json, sys, zipfile
from pathlib import Path
path, dump, cutoff, invalid = sys.argv[1:]
files = {"database.dump": Path(dump).read_bytes(), "config/deployment.env": b"synthetic config"}
with zipfile.ZipFile(path, "w") as archive:
    for name, data in files.items():
        archive.writestr(name, data)
    digests = {name: hashlib.sha256(data).hexdigest() for name, data in files.items()}
    if invalid == "true":
        digests["config/deployment.env"] = "0" * 64
    archive.writestr("manifest.json", json.dumps({"cutoff": cutoff, "release": "test-release", "files": digests}))
`, path, dump, cutoff, String(options.invalidChecksum ?? false)]));
  return fixture.encrypt(path);
}
