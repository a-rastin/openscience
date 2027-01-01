import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";

const root = fileURLToPath(new URL("../../", import.meta.url));

function serviceBlock(compose: string, name: string): string {
  const match = compose.match(
    new RegExp(`^  ${name}:\\n((?:    .*\\n|\\n)*)`, "m"),
  );
  expect(match, name).toBeTruthy();
  return match![1];
}

function readEnv(path: string): Record<string, string> {
  const values: Record<string, string> = {};
  for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
    const stripped = line.trim();
    if (!stripped || stripped.startsWith("#")) continue;
    const index = stripped.indexOf("=");
    values[stripped.slice(0, index).trim()] = stripped
      .slice(index + 1)
      .trim();
  }
  return values;
}

test("Documented commands start the stack and persistent database and document volumes survive recreation", () => {
  const compose = readFileSync(join(root, "compose.yaml"), "utf8");
  const documentRoot = "/var/lib/openscience/private-documents";
  expect(serviceBlock(compose, "postgres")).toContain("source: postgres_data");
  expect(serviceBlock(compose, "postgres")).toContain(
    "target: /var/lib/postgresql/data",
  );
  for (const name of ["django", "worker"]) {
    const block = serviceBlock(compose, name);
    expect(block, name).toContain("source: private_documents");
    expect(block, name).toContain(`target: ${documentRoot}`);
    expect(block, name).toContain(`PRIVATE_DOCUMENT_ROOT: ${documentRoot}`);
  }
  expect(serviceBlock(compose, "poller")).not.toContain("volumes:");
  expect(serviceBlock(compose, "dispatcher")).not.toContain("volumes:");
  expect(serviceBlock(compose, "poller")).not.toContain("PRIVATE_DOCUMENT");

  const required = new Set(
    [...compose.matchAll(/\$\{([A-Z0-9_]+):\?/g)].map((match) => match[1]),
  );
  for (const file of ["production.env.example", "test.env.example"]) {
    const env = readEnv(join(root, "deploy", file));
    for (const key of required) expect(env[key], `${file}:${key}`).toBeTruthy();
  }

  const guide = readFileSync(join(root, "DEPLOYMENT.md"), "utf8");
  for (const text of [
    "docker compose --env-file deploy/test.env up -d --build",
    "docker compose --env-file deploy/production.env up -d --build",
    "--force-recreate",
    "postgres_data",
    "private_documents",
    "OPENSCIENCE_ENV",
    "BOT_API_TOKEN",
    "TELEGRAM_BOT_TOKEN",
    "Docker Compose",
    "https://",
    "/admin/",
    "/static/",
    "no public bot ingress",
  ]) {
    expect(guide).toContain(text);
  }
  expect(guide).not.toContain("down -v");
}, 30_000);
