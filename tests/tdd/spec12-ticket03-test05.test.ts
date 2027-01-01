import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";

const root = fileURLToPath(new URL("../../", import.meta.url));

test("Launch checklist and deployment guide document isolated workflows, evidence redaction, failures and reruns", () => {
  const checklistPath = join(root, "LAUNCH_CHECKLIST.md");
  expect(existsSync(checklistPath)).toBe(true);
  const checklist = readFileSync(checklistPath, "utf8");
  for (const text of [
    "manage.py preflight",
    "manage.py launch_workflows",
    "OPENSCIENCE_ENV=test",
    "DEPLOYMENT_VERSION",
    "mixed_decline_refund",
    "paid_delivery_membership",
    "free_revision_delivery",
    "425",
    "100",
    "325",
    "96",
    "Final Payment",
    "Revision",
    "--check",
    "--evidence",
    "tokens",
    "personal details",
    "document contents",
    "production resources",
    "rerun",
  ]) {
    expect(checklist).toContain(text);
  }
  const guide = readFileSync(join(root, "DEPLOYMENT.md"), "utf8");
  for (const text of [
    "manage.py launch_workflows",
    "OPENSCIENCE_ENV=test",
    "DEPLOYMENT_VERSION",
    "mixed_decline_refund",
    "paid_delivery_membership",
    "free_revision_delivery",
    "--check",
    "--evidence",
    "production resources",
    "redacted",
    "rerun",
  ]) {
    expect(guide).toContain(text);
  }
  const compose = readFileSync(join(root, "compose.yaml"), "utf8");
  expect(compose).toContain("DEPLOYMENT_VERSION:");
  const testEnv = readFileSync(
    join(root, "deploy", "test.env.example"),
    "utf8",
  );
  expect(testEnv).toContain("DEPLOYMENT_VERSION=");
  const productionEnv = readFileSync(
    join(root, "deploy", "production.env.example"),
    "utf8",
  );
  expect(productionEnv).toContain("DEPLOYMENT_VERSION=");
}, 30_000);
