import { expect, test } from "vitest";
import { runLoadScenarios } from "../harness/load";
import { readHarnessState } from "../harness/state";

test("Telegram throttling honors retry delay, failed releases stay pending with backoff and exhausted sends surface to a Manager", () => {
  const state = readHarnessState();
  const result = runLoadScenarios(state, [
    "--scenario",
    "throttled_delivery",
    "--version",
    "load-test-04",
  ]);
  expect(result.code, result.output).toBe(0);
  expect(result.stdout).toContain("PASS throttled_delivery");
  expect(result.stdout).toContain("outcome: completed");
  for (const expected of [
    "rate_limit_delay_honored=true",
    "failed_release_kept_pending=true",
    "transient_failure_backoff=true",
    "exhausted_surfaced_to_manager=true",
  ]) {
    expect(result.stdout).toContain(expected);
  }
  expect(result.stdout).toContain("Load scenarios: passed");
  expect(result.output).not.toContain(state.telegramBotToken);
  expect(result.output).not.toContain(state.botApiToken);
}, 60_000);
