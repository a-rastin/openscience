import { expect, test } from "vitest";
import { runLaunchWorkflows } from "../harness/launch_workflows";
import { readHarnessState } from "../harness/state";

test("Declining a mixed 425-Star Deposit restores 100 restricted Wallet credits and completes one 325-Star refund in launch evidence", async () => {
  const state = readHarnessState();
  await fetch(`${state.telegramApiBaseUrl}/__control`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: "{}",
  });
  const controlBefore = (await (
    await fetch(`${state.telegramApiBaseUrl}/__control`)
  ).json()) as { refunds: unknown[] };
  const result = runLaunchWorkflows(state, [
    "--check",
    "mixed_decline_refund",
    "--version",
    "launch-test-02",
  ]);
  expect(result.code, result.output).toBe(0);
  expect(result.stdout).toContain("Deployment version: launch-test-02");
  expect(result.stdout).toContain("PASS mixed_decline_refund");
  expect(result.stdout).toContain("outcome: completed");
  for (const expected of [
    "dashboard_decline=true",
    "order_state=declined",
    "wallet_restored=100",
    "wallet_restored_scope_preserved=true",
    "external_refund_completed=325",
    "external_refund_calls=1",
    "refund_total=425",
    "deposit_status=refunded",
    "no_fulfillment=true",
    "bot_refund_message=true",
  ]) {
    expect(result.stdout).toContain(expected);
  }
  expect(result.stdout).toContain("Launch workflows: passed");
  const controlAfter = (await (
    await fetch(`${state.telegramApiBaseUrl}/__control`)
  ).json()) as { refunds: unknown[] };
  expect(controlAfter.refunds.length).toBe(controlBefore.refunds.length + 1);
  expect(result.output).not.toContain(state.telegramBotToken);
  expect(result.output).not.toContain(state.botApiToken);
  expect(result.output).not.toContain(state.publicChannelId);
  expect(result.output).not.toContain(state.staffChannelId);
  expect(result.output).not.toContain("Launch Decline Customer");
  expect(result.output).not.toContain("launch-charge-");
}, 60_000);
