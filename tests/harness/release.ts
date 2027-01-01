import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { expect } from "vitest";
import { command, offHostClient, recoveryFixture, succeeded } from "./backup";
import { readHarnessState } from "./state";

const services = ["django", "dispatcher", "worker", "poller"];
const oldRelease = "test-release";
const candidateRelease = "test-candidate";
const updateId = 92121001;
const owner = 92121002;

export async function releaseFixture() {
  const recovery = recoveryFixture();
  const { directory, home, store } = recovery;
  const project = `openscience-test-release-${randomBytes(5).toString("hex")}`;
  const prior = `${project}:prior`;
  const candidate = `${project}:candidate`;
  const envFile = join(directory, "release.env");
  const bootstrap = join(directory, "bootstrap.yaml");
  const archive = join(directory, "release.zip.gpg");
  const relay = `${project}-telegram`;
  const telegramSocket = join(directory, "telegram.sock");
  const { telegramBotToken, telegramApiBaseUrl } = readHarnessState();
  const processEnv = { PATH: process.env.PATH };
  let holdNext = false;
  let active = 0;
  let maxActive = 0;
  let deliveryCount = 0;
  let acknowledged = false;
  let polls = 0;
  const activity: string[] = [];
  let update: object | undefined;

  const telegram = createServer(async (request, response) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = Buffer.concat(chunks);
      if (request.url === `/bot${telegramBotToken}/getUpdates`) {
        const offset = Number(new URLSearchParams(body.toString()).get("offset"));
        polls++;
        active++;
        maxActive = Math.max(active, maxActive);
        response.on("close", () => { active--; });
        if (holdNext) {
          holdNext = false;
          activity.push("prior_poll_opened");
          response.once("close", () => activity.push("prior_poll_closed"));
          return;
        }
        if (offset > updateId) acknowledged = true;
        const result = update && !acknowledged ? [update] : [];
        if (result.length) {
          if (deliveryCount === 0) activity.push("handover_update_returned");
          deliveryCount++;
        }
        response.setHeader("Content-Type", "application/json");
        response.end(JSON.stringify({ ok: true, result }));
        return;
      }
      const upstream = await fetch(new URL(request.url!, telegramApiBaseUrl), {
        method: request.method, headers: { "Content-Type": request.headers["content-type"] ?? "", Connection: "close" },
        body: request.method === "POST" ? body : undefined,
      });
      response.writeHead(upstream.status, { "Content-Type": "application/json" });
      const payload = await upstream.json();
      if (request.url?.endsWith("/sendMessage") && payload.ok) {
        // The shared fixture omits fields aiogram requires on a Message.
        payload.result.date = Math.floor(Date.now() / 1000);
        payload.result.chat.type = "private";
      }
      response.end(JSON.stringify(payload));
    } catch {
      response.writeHead(502).end();
    }
  });

  const args = ["compose", "--env-file", envFile, "-f", "compose.yaml", "-f", bootstrap];
  const compose = (...extra: string[]) => command("kiri", [...args, ...extra], { env: processEnv, timeout: 60_000 });
  const manage = (...extra: string[]) => String(succeeded(compose("exec", "-T", "django", "python", "manage.py", ...extra))).trim();
  const sql = (statement: string) => String(succeeded(compose("exec", "-T", "postgres", "psql",
    "-XAt", "-v", "ON_ERROR_STOP=1", "-U", "openscience_test_user", "-d", "openscience_test", "-c", statement))).trim();
  function running(service: string) {
    return String(succeeded(compose("ps", "--status", "running", "-q", service))).trim();
  }

  async function cleanup() {
    command("kiri", ["rm", "-f", relay]);
    compose("down", "--volumes", "--remove-orphans");
    if (telegram.listening) {
      const closed = new Promise<void>((resolve) => telegram.close(() => resolve()));
      telegram.closeAllConnections();
      await closed;
    }
    command("kiri", ["image", "rm", candidate, prior]);
    recovery.cleanup();
  }

  try {
    const base = process.env.RELEASE_FIXTURE_IMAGE ?? process.env.RESTORE_FIXTURE_IMAGE ?? "openscience-recovery-drill:local";
    const build = (image: string, label: string, dockerfile: string) =>
      succeeded(command("kiri", ["build", "-f", "-", "--label", `openscience.release=${label}`,
        "-t", image, directory], { input: Buffer.from(dockerfile), timeout: 60_000 }));
    writeFileSync(join(directory, "receiver.py"), `
import asyncio
import os
from aiogram import Bot
from aiogram.client.session.aiohttp import AiohttpSession
from aiogram.client.telegram import TelegramAPIServer
from bot.backend import HttpBackend
from bot.poller import UpdatePoller

async def run():
    async with Bot(os.environ["TELEGRAM_BOT_TOKEN"], session=AiohttpSession(
        api=TelegramAPIServer.from_base(os.environ["TELEGRAM_API_BASE_URL"])
    )) as bot:
        await UpdatePoller(bot, HttpBackend(os.environ["BOT_API_BASE_URL"], os.environ["BOT_API_TOKEN"]),
                           idle_delay=0.1).run_forever()

asyncio.run(run())
`);
    writeFileSync(join(directory, "celery"), '#!/bin/sh\nexec python -m celery "$@"\n', { mode: 0o755 });
    build(prior, oldRelease, `FROM ${base}\nCOPY receiver.py /app/bot/main.py\nCOPY celery /usr/local/bin/celery\n`);
    const migration = "0005_release_rehearsal";
    writeFileSync(join(directory, `${migration}.py`), `
from django.db import migrations

class Migration(migrations.Migration):
    dependencies = [("catalog", "0004_rate_rush_total_within_stars_limit")]
    operations = [migrations.RunSQL("CREATE TABLE release_rehearsal (id integer PRIMARY KEY)",
                                     "DROP TABLE release_rehearsal")]
`);
    build(candidate, candidateRelease, `FROM ${prior}\nCOPY ${migration}.py /app/catalog/migrations/\n`);
    writeFileSync(bootstrap, `services:\n${services.map((name) => `  ${name}:\n    image: ${prior}\n    init: true\n`).join("")}`);
    const example = readFileSync("deploy/test.env.example", "utf8");
    const configure = (endpoint: string) => {
      const values: Record<string, string> = {
        COMPOSE_PROJECT_NAME: project, DEPLOYMENT_VERSION: oldRelease, TELEGRAM_BOT_TOKEN: telegramBotToken,
        TELEGRAM_API_BASE_URL: endpoint,
      };
      writeFileSync(envFile, example.replace(/^(\w+)=.*$/gm, (line, name) =>
        name in values ? `${name}=${values[name]}` : line), { mode: 0o600 });
    };
    configure("http://127.0.0.1:1");
    succeeded(compose("up", "-d", "--wait", "postgres", "valkey"));
    await new Promise<void>((resolve, reject) => telegram.once("error", reject).listen(telegramSocket, resolve));
    // The project-local relay reaches only the test adapter over a Unix socket.
    succeeded(command("kiri", ["run", "--rm", "--pull=never", "-d", "--name", relay,
      "--network", `${project}_default`, "--network-alias", "telegram-fixture",
      "--mount", `type=bind,source=${telegramSocket},target=/telegram.sock`, prior, "python", "-c", `
import asyncio

async def copy(reader, writer):
    while data := await reader.read(65536):
        writer.write(data)
        await writer.drain()

async def forward(reader, writer):
    upstream, peer = await asyncio.open_unix_connection("/telegram.sock")
    pipes = [asyncio.create_task(copy(reader, peer)), asyncio.create_task(copy(upstream, writer))]
    try:
        await asyncio.wait(pipes, return_when=asyncio.FIRST_COMPLETED)
    finally:
        for pipe in pipes:
            pipe.cancel()
        await asyncio.gather(*pipes, return_exceptions=True)
        peer.close()
        writer.close()

async def main():
    server = await asyncio.start_server(forward, "0.0.0.0", 8080)
    async with server:
        await server.serve_forever()

asyncio.run(main())
`]));
    configure("http://telegram-fixture:8080");
    succeeded(compose("up", "-d", "--wait", "--no-build", ...services));

    manage("shell", "-c", `
from django.contrib.auth import get_user_model
from access.models import Customer
from catalog.models import Rate
from catalog.services import update_rate
from orders.models import Order
from payments.services import handle_precheckout, start_top_up

manager = get_user_model().objects.create_superuser("release-manager", password="synthetic")
rate = Rate.objects.get(base_price=700, offering__key="thesis_proposal", degree__key="masters")
update_rate(rate.pk, expected_version=rate.version, base_price=710, rush_surcharge=rate.rush_surcharge,
            standard_days=rate.standard_days, rush_days=rate.rush_days, actor=manager)
customer = Customer.objects.create(telegram_id=${owner})
Order.objects.create(customer=customer, reference="release-order", state="delivered")
invoice = start_top_up(customer, 75)["invoice"]
assert handle_precheckout(customer, {"id": "release-top-up", "currency": "XTR", "total_amount": 75,
    "invoice_payload": invoice["payload"]})["ok"]
`);
    const invoice = JSON.parse(manage("shell", "-c", `
import json
from payments.models import PaymentAttempt
print(json.dumps(PaymentAttempt.objects.get(purpose="top_up").invoice_payload))
`).split("\n").at(-1)!);

    const remote = offHostClient(recovery);
    const kiri = String(succeeded(command("which", ["kiri"]))).trim();
    writeFileSync(join(remote.bin, "docker"), `#!/bin/bash
set -euo pipefail
# Replace only the Compose file selection. Kiri executes every operation.
args=()
while (($#)); do
  if [[ $1 == -f && $2 == */deploy/compose.backup.yaml ]]; then
    shift 2
    args+=(-f "$RELEASE_BOOTSTRAP")
  else
    args+=("$1")
    shift
  fi
done
export PATH="$RELEASE_REAL_PATH"
exec "$RELEASE_KIRI" "${'${args[@]}'}"
`, { mode: 0o700 });
    const capture = () => {
      const point = JSON.parse(String(succeeded(command(".venv/bin/python", ["deploy/backup.py", "capture",
        "--env-file", envFile, "--client", remote.client], {
        env: { ...processEnv, ...remote.env, RELEASE_KIRI: kiri, RELEASE_BOOTSTRAP: bootstrap,
          RELEASE_REAL_PATH: processEnv.PATH }, timeout: 60_000,
      }))));
      const file = readdirSync(store).filter((name) => name.endsWith(".zip.gpg")).sort().at(-1)!;
      copyFileSync(join(store, file), archive);
      return point;
    };

    async function stageHandover() {
      const initialPolls = polls;
      holdNext = true;
      await expect.poll(() => polls > initialPolls && activity.at(-1) === "prior_poll_opened",
        { timeout: 20_000 }).toBe(true);
      update = {
        update_id: updateId,
        message: {
          message_id: updateId, date: Math.floor(Date.now() / 1000), chat: { id: owner, type: "private" },
          from: { id: owner, first_name: "Synthetic", is_bot: false },
          successful_payment: {
            currency: "XTR", total_amount: 75, invoice_payload: invoice,
            telegram_payment_charge_id: "release-charge", provider_payment_charge_id: "",
          },
        },
      };
    }

    async function release(action = "upgrade", compatibility = "compatible") {
      const child = spawn(".venv/bin/python", ["deploy/release.py", action, "--env-file", envFile,
        "--current", prior, "--candidate", candidate, "--archive", archive,
        "--keyring", home, "--migration-compatibility", compatibility], { env: processEnv });
      let stdout = "", stderr = "";
      child.stdout.on("data", (chunk) => { stdout += chunk; });
      child.stderr.on("data", (chunk) => { stderr += chunk; });
      const status = await new Promise((resolve, reject) => child.once("error", reject).once("close", resolve));
      return { status, report: JSON.parse(stdout), stderr };
    }

    return { archive, prior, candidate, migration, project, capture, stageHandover, release, cleanup, compose,
      manage, sql, running, updateId, observe: () => ({ activity, maxActive, deliveryCount, acknowledged, polls }) };
  } catch (error) {
    await cleanup();
    throw error;
  }
}
