import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";

const root = fileURLToPath(new URL("../../", import.meta.url));

test("Deployment guide documents first-launch preflight, Manager setup, catalog initialization and redeployment procedure", () => {
  const guide = readFileSync(join(root, "DEPLOYMENT.md"), "utf8");
  for (const text of [
    "manage.py preflight",
    "manage.py seed_catalog",
    "manage.py manager_mfa",
    "PRIVATE_CHANNEL_ACCESS_REVIEW",
    "authorized staff",
    "administrator",
    "SUPPORT_TELEGRAM_CONTACT",
    "SUPPORT_EMAIL",
    "/paysupport",
    "700",
    "710",
    "no duplicate catalog rows",
    "one active receiver",
    "corrective action",
    "withheld",
    "redeploy",
  ]) {
    expect(guide).toContain(text);
  }
  const compose = readFileSync(join(root, "compose.yaml"), "utf8");
  expect(compose).toContain(
    "PRIVATE_CHANNEL_ACCESS_REVIEW: ${PRIVATE_CHANNEL_ACCESS_REVIEW:-}",
  );
  expect(compose).toContain("SUPPORT_TELEGRAM_CONTACT:");
  expect(compose).toContain("SUPPORT_EMAIL:");
}, 30_000);
