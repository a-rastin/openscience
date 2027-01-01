import { expect, test } from "vitest";
import { runLoadScenarios } from "../harness/load";
import { readHarnessState } from "../harness/state";

test("Streaming transfer admission rejects low disk and constrained memory, bounds concurrency and cleans interrupted partial files", () => {
  const state = readHarnessState();
  const result = runLoadScenarios(state, [
    "--scenario",
    "transfer_capacity",
    "--version",
    "load-test-02",
  ]);
  expect(result.code, result.output).toBe(0);
  expect(result.stdout).toContain("PASS transfer_capacity");
  expect(result.stdout).toContain("outcome: completed");
  for (const expected of [
    "low_disk_rejected=true",
    "constrained_memory_rejected=true",
    "bounded_concurrency=true",
    "interrupted_cleanup=true",
    "partial_not_available=true",
    "streaming_transfer_completed=true",
  ]) {
    expect(result.stdout).toContain(expected);
  }
  expect(result.stdout).toContain("Load scenarios: passed");
  expect(result.output).not.toContain(state.telegramBotToken);
  expect(result.output).not.toContain(state.botApiToken);
}, 60_000);
