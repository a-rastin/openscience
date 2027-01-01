import { expect, test } from "vitest";
import { runLaunchWorkflows } from "../harness/launch_workflows";
import { readHarnessState } from "../harness/state";

test("Paid Customer leaving the public channel before ZIP release blocks access and records redacted launch workflow evidence", async () => {
  const state = readHarnessState();
  await fetch(`${state.telegramApiBaseUrl}/__control`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: "{}",
  });
  const result = runLaunchWorkflows(state, [
    "--check",
    "paid_delivery_membership",
    "--version",
    "launch-test-01",
  ]);
  expect(result.code, result.output).toBe(0);
  expect(result.stdout).toContain("Deployment version: launch-test-01");
  expect(result.stdout).toContain("PASS paid_delivery_membership");
  expect(result.stdout).toContain("outcome: completed");
  expect(result.stdout).toContain("readiness_released_zip=false");
  expect(result.stdout).toContain("final_payment_settled=true");
  expect(result.stdout).toContain("membership_loss_blocked=true");
  expect(result.stdout).toContain("blocked_access_while_left=true");
  expect(result.stdout).toContain("no_delivery_timestamp_while_left=true");
  expect(result.stdout).toContain("rejoined_delivery_completed=true");
  expect(result.stdout).toContain("recipient_is_owner=true");
  expect(result.stdout).toContain("zip_bytes_match=true");
  expect(result.stdout).toContain("delivery_timestamp_recorded=true");
  expect(result.stdout).toContain("first_send_starts_free_revision_month=true");
  expect(result.stdout).toContain("revision_eligibility=free");
  expect(result.stdout).toContain("Launch workflows: passed");
  expect(result.output).not.toContain(state.telegramBotToken);
  expect(result.output).not.toContain(state.botApiToken);
  expect(result.output).not.toContain(state.publicChannelId);
  expect(result.output).not.toContain(state.staffChannelId);
  expect(result.output).not.toContain("launch-workflow-original-marker");
}, 60_000);
