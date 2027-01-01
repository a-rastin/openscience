import { expect, test } from "vitest";
import { runDeploymentDrill } from "../harness/monitoring";
import { readHarnessState } from "../harness/state";

test("Operational diagnostics are private and redact Customer data, payment payloads, document names and credentials", () => {
  const state = readHarnessState();
  const result = runDeploymentDrill(state, ["--scenario", "redaction"]);
  expect(result.code, result.output).toBe(0);
  expect(result.stdout).toContain("PASS redaction");
  expect(result.stdout).toContain("sensitive_data_redacted=true");
  expect(result.stdout).toContain("private_view_protected=true");
  for (const secret of [
    state.telegramBotToken,
    state.botApiToken,
    state.publicChannelId,
    state.staffChannelId,
    state.secretKey,
  ]) {
    expect(result.output).not.toContain(secret);
  }
}, 60_000);
