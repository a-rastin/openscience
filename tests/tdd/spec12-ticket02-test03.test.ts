import { expect, test } from "vitest";
import { runPreflight } from "../harness/preflight";
import { readHarnessState } from "../harness/state";

test("Preflight rejects an inaccessible channel and records a required private access review", async () => {
  const state = readHarnessState();
  const controlUrl = `${state.telegramApiBaseUrl}/__control`;
  const review = runPreflight(state, {
    PRIVATE_CHANNEL_ACCESS_REVIEW: "",
  });
  expect(review.code).not.toBe(0);
  expect(review.stdout).toContain("FAIL private_access_review");
  expect(review.stdout).toContain("action:");
  expect(review.stdout).toContain("Launch readiness: withheld");

  expect(
    (
      await fetch(controlUrl, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          memberships: {
            [String(state.telegramBotId)]: { mode: "timeout" },
          },
        }),
      })
    ).status,
  ).toBe(200);
  try {
    const inaccessible = runPreflight(state);
    expect(inaccessible.code).not.toBe(0);
    expect(inaccessible.stdout).toContain("FAIL public_channel_admin");
    expect(inaccessible.stdout).toContain("action:");
  } finally {
    await fetch(controlUrl, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
  }
}, 60_000);
