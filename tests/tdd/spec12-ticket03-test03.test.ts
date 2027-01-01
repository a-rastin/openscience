import { expect, test } from "vitest";
import { runLaunchWorkflows } from "../harness/launch_workflows";
import { readHarnessState } from "../harness/state";

test("A timely free Revision is confirmed with a 96-hour deadline and revised files deliver under the same Order without another Final Payment", async () => {
  const state = readHarnessState();
  await fetch(`${state.telegramApiBaseUrl}/__control`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: "{}",
  });
  const result = runLaunchWorkflows(state, [
    "--check",
    "free_revision_delivery",
    "--version",
    "launch-test-03",
  ]);
  expect(result.code, result.output).toBe(0);
  expect(result.stdout).toContain("Deployment version: launch-test-03");
  expect(result.stdout).toContain("PASS free_revision_delivery");
  expect(result.stdout).toContain("outcome: completed");
  for (const expected of [
    "free_revision_submitted=true",
    "revision_eligibility=free",
    "revision_confirmed_via_dashboard=true",
    "revision_deadline_hours_after_confirmation=96",
    "revised_archive_delivered=true",
    "same_order_delivered=true",
    "no_extra_final_payment=true",
    "staff_channel_mirror_sent=true",
    "original_delivery_preserved=true",
  ]) {
    expect(result.stdout).toContain(expected);
  }
  expect(result.stdout).toContain("Launch workflows: passed");
  expect(result.output).not.toContain(state.telegramBotToken);
  expect(result.output).not.toContain(state.botApiToken);
  expect(result.output).not.toContain(state.publicChannelId);
  expect(result.output).not.toContain(state.staffChannelId);
  expect(result.output).not.toContain("Launch Free Revision Customer");
  expect(result.output).not.toContain("launch-workflow-revised-marker");
}, 60_000);
