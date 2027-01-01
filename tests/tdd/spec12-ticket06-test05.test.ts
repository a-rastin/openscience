import { readdirSync, rmSync, truncateSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { encryptedSet, recoveryFixture, succeeded } from "../harness/backup";

test("Isolated verification rejects missing, corrupted and undecryptable recovery sets", () => {
  const fixture = recoveryFixture();
  const unrelatedKey = recoveryFixture();
  try {
    const older = "2027-01-01T00:00:00+00:00";
    const newer = "2027-01-01T10:00:00+00:00";
    const accepted = () => readdirSync(fixture.store).filter((name) => name.endsWith(".zip.gpg")).sort();
    succeeded(fixture.receiver(["receive"], encryptedSet(fixture, older)));
    expect(fixture.receiver(["receive"], encryptedSet(fixture, newer, { missingCaddyfile: true })).status).toBe(1);
    expect(fixture.receiver(["receive"], encryptedSet(unrelatedKey, newer)).status).toBe(1);
    expect(accepted()).toHaveLength(1);
    succeeded(fixture.receiver(["receive"], encryptedSet(fixture, newer)));
    const path = join(fixture.store, accepted()[1]);
    const verification = succeeded(fixture.receiver(["verify", path]));
    expect(JSON.parse(String(verification))).toMatchObject({ state: "verified", cutoff: newer, release: "test-release" });
    truncateSync(path, 88);
    expect(fixture.receiver(["verify", path]).status).toBe(1);
    function lastCutoff() {
      return JSON.parse(String(succeeded(fixture.receiver(["status", "--now", "2027-01-01T12:00:00Z"])))).cutoff;
    }
    expect(lastCutoff()).toBe(older);
    rmSync(path);
    expect(fixture.receiver(["verify", path]).status).toBe(1);
    expect(lastCutoff()).toBe(older);
  } finally {
    unrelatedKey.cleanup();
    fixture.cleanup();
  }
}, 40_000);
