import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { command, encryptedSet, recoveryFixture } from "../harness/backup";

test("Unknown compatibility with running processes blocks migration even with a verified recovery point", () => {
  const recovery = recoveryFixture();
  try {
    const archive = join(recovery.directory, "verified.zip.gpg");
    writeFileSync(archive, encryptedSet(recovery, new Date().toISOString()));
    const result = command(".venv/bin/python", ["deploy/release.py", "upgrade",
      "--env-file", "/nonexistent/isolated-release.env", "--current", "prior",
      "--candidate", "candidate", "--archive", archive, "--keyring", recovery.home,
      "--migration-compatibility", "unknown"]);
    expect(result.status).toBe(1);
    expect(JSON.parse(String(result.stdout))).toMatchObject({
      outcome: "blocked", failed_checks: ["migration_compatibility"],
      recovery_point: { state: "verified", release: "test-release" },
    });
  } finally {
    recovery.cleanup();
  }
});
