import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { command, deploymentEnvironment, recoveryFixture, succeeded } from "./backup";
import { readHarnessState } from "./state";

export function restoreFixture({ separateSourceFiles = false } = {}) {
  const recovery = recoveryFixture();
  const { directory, store } = recovery;
  const root = separateSourceFiles ? join(directory, "source-files") : "/var/lib/openscience/private-documents";
  const workspace = join(directory, "restored");
  const archive = join(directory, "recovery.zip.gpg");
  mkdirSync(join(store, "deletions"));
  const image = process.env.RESTORE_FIXTURE_IMAGE ?? "openscience-restore-fixture:local";
  const manager = "restore-drill-manager";
  const source = `restore_${randomBytes(6).toString("hex")}`;
  const { database } = readHarnessState();
  const connection = ["-h", database.host, "-p", String(database.port), "-U", database.user];
  const env = { ...deploymentEnvironment(root), DB_NAME: source };
  succeeded(command("createdb", [...connection, source], { env }));
  succeeded(command(".venv/bin/python", ["manage.py", "migrate", "--noinput"], { env }));

  function seed(source: string, overrides: NodeJS.ProcessEnv = {}) {
    return succeeded(command(".venv/bin/python", ["manage.py", "shell", "-c", source], {
      env: { ...env, ...overrides },
    }));
  }

  function capture(documents: Record<string, string>) {
    const dump = join(directory, "database.dump");
    const zip = join(directory, "recovery.zip");
    writeFileSync(dump, succeeded(command("pg_dump", ["-Fc", ...connection, source], { env })));
    succeeded(command(".venv/bin/python", ["-c", `
import hashlib, json, sys, zipfile
from pathlib import Path
zip_path, dump, documents, root = sys.argv[1:]
members = {
    "config/deployment.env": "DB_HOST=live-db.invalid\\nSECRET_KEY=fixture-live-secret\\n",
    "config/compose.yaml": "services: {}",
    "config/compose.resolved.json": json.dumps({"services": {"django": {"environment": {
        "PRIVATE_DOCUMENT_ROOT": root, "TELEGRAM_API_BASE_URL": "https://live-telegram.invalid",
    }}}}),
    "config/Caddyfile": "fixture config", "config/Dockerfile": "FROM scratch",
}
members.update({"documents/" + name: content for name, content in json.loads(documents).items()})
with zipfile.ZipFile(zip_path, "w") as archive:
    for name, data in members.items():
        archive.writestr(name, data)
    archive.write(dump, "database.dump")
    hashes = {}
    for name in archive.namelist():
        with archive.open(name) as stream:
            hashes[name] = hashlib.file_digest(stream, "sha256").hexdigest()
    archive.writestr("manifest.json", json.dumps({
        "cutoff": "2027-01-01T00:00:00+00:00", "release": "test-release", "files": hashes,
    }))
`, zip, dump, JSON.stringify(documents), root]));
    writeFileSync(archive, recovery.encrypt(zip));
  }

  function journal(record: object) {
    const path = join(directory, "deletion.json");
    writeFileSync(path, JSON.stringify(record));
    succeeded(recovery.receiver(["receive-deletion"], recovery.encrypt(path)));
  }

  function restore(extra: string[] = [], overrides: NodeJS.ProcessEnv = {}) {
    return command(".venv/bin/python", ["deploy/restore.py", "--archive", archive, "--store", store,
      "--keyring", recovery.home, "--workspace", workspace, "--image", image, "--actor", manager, ...extra],
    { timeout: 90_000, env: { ...process.env, ...overrides } });
  }

  function isolation(): { database: string; volumes: string[] } {
    return JSON.parse(readFileSync(join(workspace, "isolation.json"), "utf8"));
  }

  function query(sql: string) {
    return String(succeeded(command("kiri", ["exec", isolation().database, "psql",
      "-XAt", "-v", "ON_ERROR_STOP=1", "-U", "restore", "-d", "restore", "-c", sql]))).trim();
  }

  const dropSource = () => command("dropdb", ["--if-exists", ...connection, source], { env });
  return { root, workspace, manager, archive, seed, capture, journal, restore, query, isolation,
    recovery, sourceEnvironment: env, dropSource, image,
    cleanup() {
      try {
        const { database, volumes } = isolation();
        command("kiri", ["rm", "-f", database]);
        command("kiri", ["volume", "rm", ...volumes]);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      } finally {
        dropSource();
        recovery.cleanup();
      }
    },
  };
}
