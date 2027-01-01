import { expect, test } from "vitest";
import { runDeploymentDrill } from "../harness/monitoring";
import { readHarnessState } from "../harness/state";

test("PostgreSQL, dispatch and worker interruptions are detected independently and recover with a completed job", () => {
  const state = readHarnessState();
  const result = runDeploymentDrill(state, [
    "--scenario",
    "dependency_failures",
  ]);
  expect(result.code, result.output).toBe(0);
  expect(result.stdout).toContain("PASS dependency_failures");
  for (const key of [
    "postgres_detected=true",
    "dispatch_detected=true",
    "worker_detected=true",
    "postgres_recovered=true",
    "dispatch_recovered=true",
    "worker_recovered=true",
    "new_job_completed=true",
  ]) {
    expect(result.stdout).toContain(key);
  }
  expect(result.output).not.toContain(state.telegramBotToken);
  expect(result.output).not.toContain(state.botApiToken);
}, 60_000);
