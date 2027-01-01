import { expect, test } from "vitest";
import { encryptedSet, recoveryFixture, succeeded } from "../harness/backup";

test("A missed run warns before the cutoff is 24 hours old and only verification clears the warning", () => {
  const fixture = recoveryFixture();
  try {
    function status(now: string, exitCode: number) {
      const result = fixture.receiver(["status", "--now", now]);
      expect(result.status, String(result.stderr)).toBe(exitCode);
      return JSON.parse(String(result.stdout));
    }
    expect(status("2027-01-01T00:00:00Z", 1)).toEqual({ state: "no_usable_point" });
    succeeded(fixture.receiver(["receive"], encryptedSet(fixture, "2027-01-01T00:00:00Z")));
    expect(status("2027-01-01T12:00:00Z", 0)).toMatchObject({ state: "healthy", age_seconds: 43_200 });
    expect(status("2027-01-01T21:00:00Z", 1)).toMatchObject({ state: "warning", age_seconds: 75_600 });
    const corrupt = encryptedSet(fixture, "2027-01-01T20:00:00Z", { invalidChecksum: true });
    expect(fixture.receiver(["receive"], corrupt).status).toBe(1);
    expect(status("2027-01-02T00:00:00Z", 1)).toMatchObject({ state: "stale", age_seconds: 86_400 });
    succeeded(fixture.receiver(["receive"], encryptedSet(fixture, "2027-01-02T01:00:00Z")));
    expect(status("2027-01-02T02:00:00Z", 0)).toMatchObject({ state: "healthy", age_seconds: 3_600 });
  } finally {
    fixture.cleanup();
  }
}, 30_000);
