import { expect, test } from "vitest";
import { encryptedSet, recoveryFixture, succeeded } from "../harness/backup";

test("Interrupted upload preserves the cutoff and age of the last usable recovery point", () => {
  const fixture = recoveryFixture();
  try {
    succeeded(fixture.receiver(["receive"], encryptedSet(fixture, "2027-01-01T00:00:00+00:00")));
    const newer = encryptedSet(fixture, "2027-01-01T10:00:00+00:00");
    const interrupted = fixture.receiver(["receive"], newer.subarray(0, Math.floor(newer.length / 2)));
    expect(interrupted.status, String(interrupted.stderr)).toBe(1);
    const status = succeeded(fixture.receiver(["status", "--now", "2027-01-01T12:00:00+00:00"]));
    expect(JSON.parse(String(status))).toMatchObject({ cutoff: "2027-01-01T00:00:00+00:00", age_seconds: 43_200 });
  } finally {
    fixture.cleanup();
  }
}, 30_000);
