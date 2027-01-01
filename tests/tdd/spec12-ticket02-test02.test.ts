import { expect, test } from "vitest";
import { runPreflight } from "../harness/preflight";
import { readHarnessState } from "../harness/state";

test("Preflight rejects missing or identical channel IDs and credentials while keeping secrets out of output", () => {
  const state = readHarnessState();
  const identical = runPreflight(state, {
    PUBLIC_CHANNEL_ID: state.publicChannelId,
    PRIVATE_CHANNEL_ID: state.publicChannelId,
    STAFF_CHANNEL_ID: state.publicChannelId,
  });
  expect(identical.code).not.toBe(0);
  expect(identical.stdout).toContain("FAIL channels");
  expect(identical.stdout).toContain("action:");
  expect(identical.stdout).toContain("Launch readiness: withheld");
  expect(identical.output).not.toContain(state.telegramBotToken);
  expect(identical.output).not.toContain(state.botApiToken);
  expect(identical.output).not.toContain(state.publicChannelId);

  const missingSecret = runPreflight(state, {
    TELEGRAM_BOT_TOKEN: "",
  });
  expect(missingSecret.code).not.toBe(0);
  expect(missingSecret.stdout).toContain("FAIL credentials");
  expect(missingSecret.stdout).toContain("action:");
  expect(missingSecret.output).not.toContain(state.botApiToken);
  expect(missingSecret.output).not.toContain(state.publicChannelId);
}, 60_000);
