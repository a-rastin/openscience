import { expect, test } from "vitest";
import { runDeploymentDrill } from "../harness/monitoring";
import { readHarnessState } from "../harness/state";

test("Operational measurements match known event times, file sizes, latency and send outcomes with documented units and windows", () => {
  const state = readHarnessState();
  const result = runDeploymentDrill(state, [
    "--scenario",
    "operational_metrics",
  ]);
  expect(result.code, result.output).toBe(0);
  expect(result.stdout).toContain("PASS operational_metrics");
  for (const line of [
    "peak_update_rate=3 updates/min",
    "checkout_response_latency=480.0 ms",
    "oldest_pending_job_age=2700.0 seconds",
    "queued_file_bytes=3500 bytes",
    "daily_storage_growth=100.0 bytes/day",
    "failed_sends=2 sends",
    "peak_update_rate_window=last 24 hours (1-minute buckets)",
    "daily_storage_growth_window=last 7 days (average per UTC day)",
  ]) {
    expect(result.stdout).toContain(line);
  }
  expect(result.output).not.toContain(state.telegramBotToken);
  expect(result.output).not.toContain(state.botApiToken);
  expect(result.output).not.toContain(state.publicChannelId);
  expect(result.output).not.toContain(state.staffChannelId);
}, 60_000);
