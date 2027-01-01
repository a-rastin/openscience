import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";

const root = fileURLToPath(new URL("../../", import.meta.url));

test("Operations troubleshooting guide documents metrics, failure responses, capacity warnings, redaction and worker scaling", () => {
  const operationsPath = join(root, "OPERATIONS.md");
  expect(existsSync(operationsPath)).toBe(true);
  const guide = readFileSync(operationsPath, "utf8");
  for (const text of [
    "manage.py deployment_health",
    "manage.py deployment_drill",
    "/admin/operations/health/",
    "DEPLOYMENT_CHECK_INTERVAL_SECONDS",
    "60 seconds",
    "poller_progress",
    "dependency_failures",
    "operational_metrics",
    "storage_capacity",
    "redaction",
    "idle",
    "stalled",
    "PostgreSQL",
    "dispatcher",
    "worker",
    "temporary disk",
    "persistent volume",
    "DEPLOYMENT_MIN_FREE_BYTES",
    "DEPLOYMENT_MIN_FREE_RATIO",
    "peak_update_rate",
    "updates/min",
    "checkout_response_latency",
    "ms",
    "oldest_pending_job_age",
    "seconds",
    "queued_file_bytes",
    "bytes",
    "daily_storage_growth",
    "bytes/day",
    "failed_sends",
    "sends",
    "last 24 hours",
    "last 7 days",
    "Add workers",
    "one poller",
    "Customer data",
    "payment payloads",
    "document names",
    "credentials",
    "redacted",
  ]) {
    expect(guide).toContain(text);
  }
  const deployment = readFileSync(join(root, "DEPLOYMENT.md"), "utf8");
  for (const text of [
    "OPERATIONS.md",
    "manage.py deployment_health",
    "manage.py deployment_drill",
    "/admin/operations/health/",
    "DEPLOYMENT_CHECK_INTERVAL_SECONDS",
    "peak_update_rate",
    "oldest_pending_job_age",
    "failed_sends",
    "Add workers",
    "one poller",
  ]) {
    expect(deployment).toContain(text);
  }
}, 30_000);
