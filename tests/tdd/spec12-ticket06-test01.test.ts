import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { command, databaseDump, recoveryFixture, succeeded } from "../harness/backup";

test("Interrupted upload preserves the cutoff and age of the last usable recovery point", () => {
  const fixture = recoveryFixture();
  try {
    const dump = join(fixture.directory, "database.dump");
    writeFileSync(dump, databaseDump());
    function encryptedSet(cutoff: string) {
      const path = join(fixture.directory, "set.zip");
      succeeded(command(".venv/bin/python", ["-c", `
import hashlib, json, sys, zipfile
path, dump, cutoff = sys.argv[1:]
files = {"database.dump": open(dump, "rb").read(), "config/deployment.env": b"synthetic config"}
with zipfile.ZipFile(path, "w") as archive:
    for name, data in files.items():
        archive.writestr(name, data)
    archive.writestr("manifest.json", json.dumps({"cutoff": cutoff, "release": "test-release",
        "files": {name: hashlib.sha256(data).hexdigest() for name, data in files.items()}}))
`, path, dump, cutoff]));
      return fixture.encrypt(path);
    }
    succeeded(fixture.receiver(["receive"], encryptedSet("2027-01-01T00:00:00+00:00")));
    const newer = encryptedSet("2027-01-01T10:00:00+00:00");
    const interrupted = fixture.receiver(["receive"], newer.subarray(0, Math.floor(newer.length / 2)));
    expect(interrupted.status, String(interrupted.stderr)).toBe(1);
    const status = succeeded(fixture.receiver(["status", "--now", "2027-01-01T12:00:00+00:00"]));
    expect(JSON.parse(String(status))).toMatchObject({ cutoff: "2027-01-01T00:00:00+00:00", age_seconds: 43_200 });
  } finally {
    fixture.cleanup();
  }
}, 30_000);
