import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";

const root = fileURLToPath(new URL("../../", import.meta.url));

test("Deployment guides document load scenarios, transfer limits, worker scaling and single poller", () => {
  const operations = readFileSync(join(root, "OPERATIONS.md"), "utf8");
  for (const text of [
    "manage.py deployment_load",
    "slow_upload_checkout",
    "transfer_capacity",
    "transfer_limits",
    "throttled_delivery",
    "backlog_drainage",
    "TRANSFER_MAX_CONCURRENCY",
    "TRANSFER_MAX_IN_FLIGHT_BYTES",
    "TRANSFER_MIN_FREE_BYTES",
    "TRANSFER_TEMP_ROOT",
    "--workers",
    "--evidence",
    "one poller",
    "Add workers",
    "peak_update_rate",
    "checkout_response_latency",
    "oldest_pending_job_age",
    "queued_file_bytes",
    "failed_sends",
    "throttl",
    "redacted",
  ]) {
    expect(operations).toContain(text);
  }
  const deployment = readFileSync(join(root, "DEPLOYMENT.md"), "utf8");
  for (const text of [
    "manage.py deployment_load",
    "slow_upload_checkout",
    "transfer_capacity",
    "transfer_limits",
    "throttled_delivery",
    "backlog_drainage",
    "--workers",
    "scale worker",
    "one poller",
    "OPERATIONS.md",
  ]) {
    expect(deployment).toContain(text);
  }
  const checklist = readFileSync(join(root, "LAUNCH_CHECKLIST.md"), "utf8");
  for (const text of [
    "manage.py deployment_load",
    "slow_upload_checkout",
    "transfer_capacity",
    "transfer_limits",
    "throttled_delivery",
    "backlog_drainage",
    "one poller",
  ]) {
    expect(checklist).toContain(text);
  }
  const compose = readFileSync(join(root, "compose.yaml"), "utf8");
  for (const text of [
    "TRANSFER_MAX_CONCURRENCY",
    "TRANSFER_MAX_IN_FLIGHT_BYTES",
    "TRANSFER_MIN_FREE_BYTES",
  ]) {
    expect(compose).toContain(text);
  }
}, 30_000);
