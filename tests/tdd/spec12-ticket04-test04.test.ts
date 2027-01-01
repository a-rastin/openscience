import { expect, test } from "vitest";
import { runDeploymentDrill } from "../harness/monitoring";
import { readHarnessState } from "../harness/state";

test("Low temporary disk and nearly full persistent volume identify their storage and clear when capacity returns", () => {
  const state = readHarnessState();
  const result = runDeploymentDrill(state, [
    "--scenario",
    "storage_capacity",
  ]);
  expect(result.code, result.output).toBe(0);
  expect(result.stdout).toContain("PASS storage_capacity");
  for (const line of [
    "temporary_warning_detected=true",
    "persistent_warning_detected=true",
    "temporary_recovered=true",
    "persistent_recovered=true",
  ]) {
    expect(result.stdout).toContain(line);
  }
  expect(result.output).not.toContain(state.telegramBotToken);
  expect(result.output).not.toContain(state.botApiToken);
}, 60_000);
