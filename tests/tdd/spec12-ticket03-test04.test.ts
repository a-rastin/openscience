import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { runLaunchWorkflows } from "../harness/launch_workflows";
import { readHarnessState } from "../harness/state";

test("Launch workflows stop when production resources are selected and write redacted failure evidence", () => {
  const state = readHarnessState();
  const directory = mkdtempSync(join(tmpdir(), "openscience-launch-evidence-"));
  try {
    const evidencePath = join(directory, "evidence.txt");
    const result = runLaunchWorkflows(
      state,
      [
        "--check",
        "paid_delivery_membership",
        "--version",
        "prod-stop-04",
        "--evidence",
        evidencePath,
      ],
      {
        OPENSCIENCE_ENV: "production",
        COMPOSE_PROJECT_NAME: "openscience",
      },
    );
    expect(result.code).not.toBe(0);
    expect(result.stdout).toContain("FAIL isolation");
    expect(result.stdout).toContain("outcome: stopped: production resources selected");
    expect(result.stdout).toContain("action:");
    expect(result.stdout).toContain("Launch workflows: failed");
    expect(result.output).not.toContain(state.telegramBotToken);
    expect(result.output).not.toContain(state.botApiToken);
    expect(result.output).not.toContain(state.publicChannelId);
    expect(result.output).not.toContain(state.staffChannelId);
    const evidence = readFileSync(evidencePath, "utf8");
    expect(evidence).toContain("Deployment version: prod-stop-04");
    expect(evidence).toContain("FAIL isolation");
    expect(evidence).not.toContain(state.telegramBotToken);
    expect(evidence).not.toContain(state.botApiToken);
    expect(evidence).not.toContain(state.publicChannelId);
    expect(evidence).not.toContain(state.staffChannelId);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}, 60_000);
