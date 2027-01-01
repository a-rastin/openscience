import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect } from "vitest";
import { command, offHostClient, recoveryFixture, succeeded } from "./backup";
import { readHarnessState } from "./state";

const services = ["django", "dispatcher", "worker", "poller"];
const oldRelease = "test-release";
const candidateRelease = "test-candidate";
const updateId = 92121001;
const owner = 92121002;

export async function releaseFixture({ breakOrderLookup = false, incompatibleSchema = false } = {}) {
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
  const { telegramBotToken, telegramApiBaseUrl, telegramBotUsername } = readHarnessState();
  const processEnv = { PATH: process.env.PATH };
  let holdNext = false;
  let active = 0;
  let maxActive = 0;
  let deliveryCount = 0;
  let acknowledged = false;
  let polls = 0;
  let refunds = 0;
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
      if (request.url?.endsWith("/refundStarPayment")) refunds++;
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
    const operations = [
      `migrations.RunSQL("CREATE TABLE release_rehearsal (id integer PRIMARY KEY)",
                                     "DROP TABLE release_rehearsal")`,
    ];
    if (incompatibleSchema) {
      operations.push(
        `migrations.RunSQL("ALTER TABLE catalog_rate RENAME COLUMN base_price TO base_price_v2",
                        "ALTER TABLE catalog_rate RENAME COLUMN base_price_v2 TO base_price")`,
      );
    }
    writeFileSync(join(directory, `${migration}.py`), `
from django.db import migrations

class Migration(migrations.Migration):
    dependencies = [("catalog", "0004_rate_rush_total_within_stars_limit")]
    operations = [${operations.join(", ")}]
`);
    const candidateFiles = [`COPY ${migration}.py /app/catalog/migrations/`];
    if (incompatibleSchema) {
      const models = readFileSync("catalog/models.py", "utf8").replace(
        "    base_price = models.PositiveIntegerField()",
        '    base_price = models.PositiveIntegerField(db_column="base_price_v2")',
      );
      writeFileSync(join(directory, "catalog_models.py"), models);
      candidateFiles.push("COPY catalog_models.py /app/catalog/models.py");
    }
    if (breakOrderLookup) {
      writeFileSync(join(directory, "broken_views.py"),
        readFileSync("access/views.py", "utf8") + "\norder_detail = lambda *_args: None\n");
      candidateFiles.push("COPY broken_views.py /app/access/views.py");
    }
    build(candidate, candidateRelease, `FROM ${prior}\n${candidateFiles.join("\n")}\n`);
    writeFileSync(bootstrap, `services:\n${services.map((name) => `  ${name}:\n    image: ${prior}\n    init: true\n`).join("")}`);
    const example = readFileSync("deploy/test.env.example", "utf8");
    const configure = (endpoint: string) => {
      const values: Record<string, string> = {
        COMPOSE_PROJECT_NAME: project, DEPLOYMENT_VERSION: oldRelease, TELEGRAM_BOT_TOKEN: telegramBotToken,
        TELEGRAM_API_BASE_URL: endpoint, TELEGRAM_BOT_USERNAME: telegramBotUsername,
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
        "--keyring", home, action === "rollback" ? "--rollback-compatibility" : "--migration-compatibility",
        compatibility], { env: processEnv });
      let stdout = "", stderr = "";
      child.stdout.on("data", (chunk) => { stdout += chunk; });
      child.stderr.on("data", (chunk) => { stderr += chunk; });
      const status = await new Promise((resolve, reject) => child.once("error", reject).once("close", resolve));
      return { status, report: stdout ? JSON.parse(stdout) : undefined, stderr };
    }

    async function orderDetail() {
      const { stdout } = await promisify(execFile)("kiri", [...args, "exec", "-T", "django", "python", "-c", `
import json
import os
from urllib.error import HTTPError
from urllib.request import Request, urlopen

request = Request("http://localhost:8000/private/v1/updates/", data=json.dumps({
    "kind": "callback", "text": "order:release-order", "chat_type": "private",
}).encode(), headers={
    "Authorization": "Bearer " + os.environ["BOT_API_TOKEN"],
    "X-Telegram-Sender-Id": "${owner}",
    "Content-Type": "application/json",
})
try:
    with urlopen(request, timeout=10) as response:
        print(json.dumps({"status": response.status, "body": json.load(response)}))
except HTTPError as response:
    print(json.dumps({"status": response.code, "body": json.load(response)}))
`], { env: processEnv, timeout: 15_000 });
      return JSON.parse(stdout);
    }

    function queueRefund() {
      manage("shell", "-c", `
from datetime import timedelta
from django.contrib.auth import get_user_model
from django.db import transaction
from django.utils import timezone
from access.models import Customer
from orders.models import Order
from orders.services import decline_order
from outbox.models import OutboxWork
from payments.models import PaymentObligation
from payments.services import handle_precheckout, handle_successful_payment, start_deposit
from quotes.models import Quote

with transaction.atomic():
    customer = Customer.objects.create(telegram_id=92121003)
    order = Order.objects.create(customer=customer, reference="release-refund", state="awaiting_deposit",
                                 intake_completed=True)
    quote = Quote.objects.create(order=order, option="rush", total=200, duration=3)
    PaymentObligation.objects.create(quote=quote, kind="deposit", amount=100)
    PaymentObligation.objects.create(quote=quote, kind="final_payment", amount=100)
    invoice = start_deposit(customer, order.reference)["invoice"]
    evidence = {"currency": "XTR", "total_amount": 100, "invoice_payload": invoice["payload"]}
    assert handle_precheckout(customer, {**evidence, "id": "release-refund-checkout"})["ok"]
    assert handle_successful_payment(customer, {**evidence, "telegram_payment_charge_id": "release-refund-charge"})
    order.refresh_from_db()
    decline_order(order.pk, actor=get_user_model().objects.get(username="release-manager"),
                  reviewed_version=order.version, correlation_key="release-refund-decline")
    OutboxWork.objects.filter(work_type="refund").update(next_retry_at=timezone.now() + timedelta(hours=1))
`);
    }

    function appImages() {
      const ids = services.flatMap((service) => running(service).split(/\s+/)).filter(Boolean);
      if (ids.length === 0) return [];
      return JSON.parse(String(succeeded(command("kiri", ["inspect", ...ids]))))
        .map((container: { Image: string }) => container.Image);
    }

    async function restoreAndResume(cutoff: string) {
      if (services.some((service) => running(service))) {
        throw new Error("application services must be paused before restore");
      }
      const work = join(directory, "restore-work");
      mkdirSync(work);
      writeFileSync(join(work, "archive.zip"), succeeded(command("gpg",
        ["--homedir", home, "--batch", "--no-tty", "--decrypt", archive])));
      succeeded(command(".venv/bin/python", ["-c", `
import shutil, sys, zipfile
from pathlib import Path
source, target = Path(sys.argv[1]), Path(sys.argv[2])
with zipfile.ZipFile(source) as archive:
    for name in archive.namelist():
        if name == "database.dump" or name.startswith("documents/"):
            path = target / name
            path.parent.mkdir(parents=True, exist_ok=True)
            with archive.open(name) as stream, path.open("wb") as output:
                shutil.copyfileobj(stream, output)
`, join(work, "archive.zip"), work]));
      mkdirSync(join(work, "documents"), { recursive: true });
      succeeded(compose("exec", "-T", "postgres", "sh", "-ec",
        'PGPASSWORD="$POSTGRES_PASSWORD" psql -X -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" '
        + '-c "DROP SCHEMA public CASCADE; CREATE SCHEMA public;"'));
      succeeded(command("kiri", [...args, "exec", "-T", "postgres", "sh", "-ec",
        'PGPASSWORD="$POSTGRES_PASSWORD" pg_restore --exit-on-error --no-owner --no-privileges '
        + '-U "$POSTGRES_USER" -d "$POSTGRES_DB"'],
      { input: readFileSync(join(work, "database.dump")), env: processEnv, timeout: 60_000 }));
      succeeded(command("kiri", [...args, "run", "--rm", "--no-deps", "-T",
        "--volume", `${join(work, "documents")}:/restore-documents:ro`, "django", "python", "-c", `
import shutil
from pathlib import Path
source, target = Path("/restore-documents"), Path("/var/lib/openscience/private-documents")
if target.exists():
    for child in target.iterdir():
        shutil.rmtree(child) if child.is_dir() else child.unlink()
target.mkdir(parents=True, exist_ok=True)
shutil.copytree(source, target, dirs_exist_ok=True)
`], { env: processEnv, timeout: 30_000 }));
      const runManage = async (extra: string[], environment: string[] = []) => {
        const { stdout } = await promisify(execFile)("kiri",
          [...args, "run", "--rm", "--no-deps", "-T", ...environment, "django", "python", "manage.py", ...extra],
          { env: processEnv, timeout: 60_000, maxBuffer: 16 * 1024 * 1024 });
        return stdout.trim();
      };
      await runManage(["shell", "-c", `
from audit.models import ManagerAction
from django.contrib.auth import get_user_model
ManagerAction.objects.create(manager=get_user_model().objects.get(username="release-manager"),
    operation="validate_recovery", target_type="recovery_point", target_id="${cutoff}",
    correlation_key="release-rollback-validation")
`]);
      succeeded(compose("exec", "-T", "valkey", "valkey-cli", "-n", "1", "FLUSHDB"));
      const reconciled = JSON.parse((await runManage(["reconcile_recovery", "--actor", "release-manager",
        "--cutoff", cutoff], ["-e", "OPENSCIENCE_ENV=restore"])).split("\n").at(-1)!);
      const replayed = JSON.parse((await runManage(["replay_recovery", "--actor", "release-manager",
        "--cutoff", cutoff])).split("\n").at(-1)!);
      succeeded(compose("up", "-d", "--wait", "--no-build", "django", "dispatcher", "worker"));
      succeeded(compose("up", "-d", "--no-build", "poller"));
      return { reconciled, replayed };
    }

    return { archive, prior, candidate, migration, project, capture, stageHandover, release, cleanup, compose,
      manage, sql, running, appImages, orderDetail, queueRefund, restoreAndResume, updateId,
      observe: () => ({ activity, maxActive, deliveryCount, acknowledged, polls, refunds }) };
  } catch (error) {
    await cleanup();
    throw error;
  }
}
