import { expect, test } from "vitest";
import { runLoadScenarios } from "../harness/load";
import { readHarnessState } from "../harness/state";

test("Transfer limits accept exactly 20 MB and 50 MB and reject above each limit without advancing intake or readiness", () => {
  const state = readHarnessState();
  const result = runLoadScenarios(state, [
    "--scenario",
    "transfer_limits",
    "--version",
    "load-test-03",
  ]);
  expect(result.code, result.output).toBe(0);
  expect(result.stdout).toContain("PASS transfer_limits");
  expect(result.stdout).toContain("outcome: completed");
  for (const expected of [
    "customer_limit_exact_accepted=true",
    "customer_limit_over_rejected=true",
    "intake_not_advanced=true",
    "outgoing_limit_exact_accepted=true",
    "outgoing_limit_over_rejected=true",
    "order_not_marked_ready=true",
  ]) {
    expect(result.stdout).toContain(expected);
  }
  expect(result.stdout).toContain("Load scenarios: passed");
  expect(result.output).not.toContain(state.telegramBotToken);
  expect(result.output).not.toContain(state.botApiToken);
}, 180_000);
