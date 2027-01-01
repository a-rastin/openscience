import { expect, test } from "vitest";
import { runLoadScenarios } from "../harness/load";
import { readHarnessState } from "../harness/state";

test("A slow upload does not delay a synchronous pre-checkout answer and unfinished validation is rejected safely", () => {
  const state = readHarnessState();
  const result = runLoadScenarios(state, [
    "--scenario",
    "slow_upload_checkout",
    "--version",
    "load-test-01",
  ]);
  expect(result.code, result.output).toBe(0);
  expect(result.stdout).toContain("Deployment version: load-test-01");
  expect(result.stdout).toContain("PASS slow_upload_checkout");
  expect(result.stdout).toContain("outcome: completed");
  for (const expected of [
    "slow_transfer_did_not_delay_checkout=true",
    "checkout_answer_within_deadline=true",
    "valid_attempt_approved=true",
    "unfinished_validation_rejected=true",
    "unfinished_rejected_within_ten_seconds=true",
    "approval_settled_nothing=true",
  ]) {
    expect(result.stdout).toContain(expected);
  }
  expect(result.stdout).toMatch(/checkout_answer_ms=\d+/);
  expect(result.stdout).toMatch(/unfinished_answer_ms=\d+/);
  expect(result.stdout).toContain("Load scenarios: passed");
  expect(result.output).not.toContain(state.telegramBotToken);
  expect(result.output).not.toContain(state.botApiToken);
  expect(result.output).not.toContain(state.publicChannelId);
  expect(result.output).not.toContain(state.staffChannelId);
  expect(result.output).not.toContain("Load Customer");
}, 60_000);
