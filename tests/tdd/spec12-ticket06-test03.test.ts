import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { command, offHostClient, succeeded } from "../harness/backup";
import { restoreFixture } from "../harness/restore";

test("A file change during coordinated capture is rejected and the verified set agrees with PostgreSQL", () => {
  const source = restoreFixture({ separateSourceFiles: true });
  try {
    const fixture = source.recovery;
    const { bin, client, env: remote } = offHostClient(fixture);
    const docs = source.root;
    mkdirSync(docs);
    const config = join(fixture.directory, "deployment.env");
    writeFileSync(config, "DEPLOYMENT_VERSION=fixture-release\nSECRET_KEY=fixture-config-secret\n");
    const document = join(docs, "fixture-file");
    const env = { ...source.sourceEnvironment, ...remote, TEST_DOCUMENT: document,
      TEST_COMPOSE_LOG: join(fixture.directory, "compose.log") };
    const data = "version one of the private document";
    const digest = createHash("sha256").update(data).digest("hex");
    writeFileSync(document, data);
    succeeded(command(".venv/bin/python", ["manage.py", "shell", "-c", `
import os
from access.models import Customer
from orders.models import FileReference, Order
customer = Customer.objects.create(telegram_id=920120603, display_name="Backup fixture")
order = Order.objects.create(customer=customer, reference="capture-fixture", title="Capture fixture")
FileReference.objects.create(order=order, reference="fixture-file", storage_path=os.environ["TEST_DOCUMENT"],
    checksum="${digest}", size=${data.length})
`], { env }));
    writeFileSync(join(bin, "docker"), `#!/bin/bash
set -euo pipefail
shift 3
while [[ $1 == -f ]]; do shift 2; done
printf '%s\n' "$*" >> "$TEST_COMPOSE_LOG"
case $1 in
  config) echo '{"services":{"django":{"environment":{"DEPLOYMENT_VERSION":"fixture-release"}}}}' ;;
  ps) printf '%s\n' django poller dispatcher worker postgres ;;
  stop|start) ;;
  exec)
    if [[ " $* " == *' django '* ]]; then
      echo fixture-release
    else
      pg_dump -Fc -h "$DB_HOST" -p "$DB_PORT" -U "$DB_USER" "$DB_NAME"
      if [[ $TEST_CHANGE_DOCUMENT == yes ]]; then printf 'unexpected version' > "$TEST_DOCUMENT"; fi
    fi ;;
  run) .venv/bin/python manage.py backup_documents ;;
  *) exit 77 ;;
esac
`, { mode: 0o700 });
    const capture = (change: boolean) => command(".venv/bin/python", ["deploy/backup.py", "capture",
      "--env-file", config, "--client", client], { env: { ...env, TEST_CHANGE_DOCUMENT: change ? "yes" : "no" } });
    const failed = capture(true);
    expect(failed.status, String(failed.stderr)).toBe(1);
    expect(String(failed.stderr)).toContain("capture failed");
    expect(fixture.receiver(["status"]).status).toBe(1);
    expect(readFileSync(env.TEST_COMPOSE_LOG, "utf8")).toMatch(/stop .*django[\s\S]*start .*django/);
    writeFileSync(document, data);
    succeeded(capture(false));
    const wire = readFileSync(remote.TEST_RECOVERY_WIRE);
    expect(wire.includes(Buffer.from(data))).toBe(false);
    expect(wire.includes(Buffer.from("fixture-config-secret"))).toBe(false);
    const plaintext = join(fixture.directory, "recovery.zip");
    succeeded(command("gpg", ["--homedir", fixture.home, "--batch", "--output", plaintext, "--decrypt", remote.TEST_RECOVERY_WIRE]));
    const database = join(fixture.directory, "restored.dump");
    const inspected = succeeded(command(".venv/bin/python", ["-c", `
import json, sys, zipfile
from pathlib import Path
with zipfile.ZipFile(sys.argv[1]) as archive:
    Path(sys.argv[2]).write_bytes(archive.read("database.dump"))
    print(json.dumps({"manifest": json.loads(archive.read("manifest.json")),
        "document": archive.read("documents/fixture-file").decode(), "members": sorted(archive.namelist())}))
`, plaintext, database]));
    const result = JSON.parse(String(inspected));
    expect(result.manifest).toMatchObject({ release: "fixture-release", files: { "documents/fixture-file": digest } });
    expect(result.manifest.cutoff).toMatch(/Z$|\+00:00$/);
    expect(result.document).toBe(data);
    expect(result.members).toEqual(expect.arrayContaining(["database.dump", "config/deployment.env", "config/Caddyfile", "config/compose.yaml", "manifest.json"]));
    const restored = succeeded(command("pg_restore", ["--file=-", "--data-only", "--table=orders_filereference", database]));
    const row = String(restored).split("\n").map((line) => line.split("\t")).find((fields) => fields.includes("fixture-file"));
    expect(row).toEqual(expect.arrayContaining([document, digest, String(data.length)]));
  } finally {
    source.cleanup();
  }
}, 40_000);
