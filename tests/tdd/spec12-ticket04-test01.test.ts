import { expect, test } from "vitest";
import { runDeploymentDrill } from "../harness/monitoring";
import { readHarnessState } from "../harness/state";

test("A stalled poller is distinguished from successful empty polls and reports recovery", () => {
  const state = readHarnessState();
  const result = runDeploymentDrill(state, [
    "--scenario",
    "poller_progress",
  ]);
  expect(result.code, result.output).toBe(0);
  expect(result.stdout).toContain("PASS poller_progress");
  expect(result.stdout).toContain("empty_poll_idle=true");
  expect(result.stdout).toContain("stalled_detected=true");
  expect(result.stdout).toContain("recovered_idle=true");
  expect(result.output).not.toContain(state.telegramBotToken);
  expect(result.output).not.toContain(state.botApiToken);
}, 60_000);
