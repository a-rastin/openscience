import { expect, test } from "vitest";
import { command } from "../harness/backup";

test("An upgrade cannot migrate without a verified restorable recovery point", () => {
  const result = command(".venv/bin/python", ["deploy/release.py", "upgrade",
    "--env-file", "/nonexistent/isolated-release.env", "--current", "prior",
    "--candidate", "candidate", "--archive", "/nonexistent/recovery.zip.gpg",
    "--keyring", "/nonexistent/keyring", "--migration-compatibility", "compatible"]);
  expect(result.status).toBe(1);
  expect(JSON.parse(String(result.stdout))).toEqual({
    outcome: "blocked", failed_checks: ["restorable_recovery_point"],
  });
});
