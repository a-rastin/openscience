import { expect, test } from "vitest";
import { runLoadScenarios } from "../harness/load";
import { readHarnessState } from "../harness/state";

test("Backlog load scenario records workload and metrics, drains with added workers while checkout stays responsive with one poller", () => {
  const state = readHarnessState();
  const result = runLoadScenarios(state, [
    "--scenario",
    "backlog_drainage",
    "--workers",
    "3",
    "--version",
    "load-test-05",
  ]);
  expect(result.code, result.output).toBe(0);
  expect(result.stdout).toContain("PASS backlog_drainage");
  expect(result.stdout).toContain("outcome: completed");
  for (const expected of [
    "workload_updates=5",
    "resource_transfer_max_concurrency=",
    "resource_transfer_max_in_flight_bytes=",
    "resource_transfer_min_free_bytes=",
    "peak_update_rate=",
    "checkout_response_latency=",
    "oldest_pending_job_age=",
    "queued_file_bytes=",
    "failed_sends=",
    "worker_count=3",
    "queue_drained=true",
    "checkout_responsive=true",
    "poller_count=1",
    "one_poller=true",
  ]) {
    expect(result.stdout).toContain(expected);
  }
  expect(result.stdout).toContain("Load scenarios: passed");
  expect(result.output).not.toContain(state.telegramBotToken);
  expect(result.output).not.toContain(state.botApiToken);
}, 60_000);
