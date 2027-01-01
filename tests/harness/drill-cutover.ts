import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { expect } from "vitest";
import { command, succeeded } from "./backup";
import type { restoreFixture } from "./restore";
import { readHarnessState } from "./state";

const owner = 92120901;
const stranger = 92120902;
const heldCharge = "drill-uncertain";
const completedCharge = "drill-completed";
const newCharge = "drill-post-backup";
const notice = "Synthetic recovery retry";
const inventory = `
from django.apps import apps
records = [f"{label}:{pk}" for label in (
    "access.Customer", "orders.Order", "orders.FileReference", "orders.DocumentDeletion",
    "orders.DeliverySend", "quotes.Quote", "payments.PaymentObligation",
    "payments.PaymentAttempt", "payments.PaymentReceipt", "outbox.RefundPortion",
    "wallet.WalletGrant", "wallet.WalletLedgerEntry",
) for pk in apps.get_model(label).objects.values_list("pk", flat=True)]
`;

async function freePort() {
  const listener = createServer();
  return new Promise<number>((resolve, reject) => {
    listener.once("error", reject).listen(0, "127.0.0.1", () => {
      const address = listener.address();
      listener.close((error) => {
        if (error || !address || typeof address === "string") reject(error ?? new Error("No loopback port"));
        else resolve(address.port);
      });
    });
  });
}

export function drillCutover(fixture: ReturnType<typeof restoreFixture>, baseline: string) {
  const state = readHarnessState();
  const telegram = {
    TELEGRAM_API_BASE_URL: state.telegramApiBaseUrl,
    TELEGRAM_BOT_TOKEN: state.telegramBotToken,
    TELEGRAM_BOT_USERNAME: state.telegramBotUsername,
    PUBLIC_CHANNEL_ID: state.publicChannelId,
    PUBLIC_CHANNEL_JOIN_URL: state.publicChannelJoinUrl,
    STAFF_CHANNEL_ID: state.staffChannelId,
    BOT_API_TOKEN: state.botApiToken,
  };
  // Synchronous container commands can outlast the HTTP keep-alive timeout.
  const observation = async () => (await fetch(`${state.telegramApiBaseUrl}/__control`,
    { headers: { Connection: "close" } })).json();
  async function telegramControl(payload: object) {
    const response = await fetch(`${state.telegramApiBaseUrl}/__control/telegram`, {
      method: "PUT", headers: { "Content-Type": "application/json", Connection: "close" },
      body: JSON.stringify(payload),
    });
    expect(response.ok).toBe(true);
  }
  const refundSends = (observed: Awaited<ReturnType<typeof observation>>, charge: string) =>
    observed.refunds.filter((entry: { telegramPaymentChargeId: string }) => entry.telegramPaymentChargeId === charge).length;

  async function prepareCutover() {
    const reset = await fetch(`${state.telegramApiBaseUrl}/__control`, {
      method: "PUT", headers: { "Content-Type": "application/json", Connection: "close" },
      body: JSON.stringify({ memberships: { [owner]: { status: "member" }, [stranger]: { status: "member" } } }),
    });
    expect(reset.ok).toBe(true);
    fixture.seed(`
from datetime import timedelta
from django.utils import timezone
from access.models import Customer
from orders.models import DeliverySend, FileReference
from outbox.models import OutboxWork
from payments.services import handle_precheckout, start_top_up

owner = Customer.objects.get(telegram_id=${owner})
Customer.objects.create(telegram_id=${stranger})
invoice = start_top_up(owner, 75)["invoice"]
assert handle_precheckout(owner, {"id": "drill-top-up", "currency": "XTR", "total_amount": 75,
    "invoice_payload": invoice["payload"]})["ok"]
for doc in FileReference.objects.filter(reference__in=["intact", "deleted"]):
    DeliverySend.objects.create(order=doc.order, file_reference=doc, version=doc.version,
        recipient_telegram_id=${owner}, message_id=doc.pk, sent_at=timezone.now())
past = timezone.now() - timedelta(minutes=5)
OutboxWork.objects.create(work_type="notification", effect_key="drill-retry", target_version=1,
    payload={"telegram_id": ${owner}, "text": "${notice}"}, next_retry_at=past,
    lease_expires_at=past, claim_token="expired-drill-lease")
`, telegram);
    for (const [index, charge] of [completedCharge, heldCharge].entries()) {
      await telegramControl({ mode: index === 0 ? "success" : "drop_after_act" });
      fixture.seed(`
from django.contrib.auth import get_user_model
from access.models import Customer
from orders.models import Order
from orders.services import decline_order
from outbox.models import OutboxWork
from outbox.worker import process_outbox_work
from payments.models import PaymentObligation
from payments.services import handle_precheckout, handle_successful_payment, start_deposit
from quotes.models import Quote

manager = get_user_model().objects.get(username="${fixture.manager}")
payer = Customer.objects.create(telegram_id=${92120903 + index})
order = Order.objects.create(customer=payer, reference="${charge}", state="awaiting_deposit", intake_completed=True)
quote = Quote.objects.create(order=order, option="rush", total=200, duration=3)
PaymentObligation.objects.create(quote=quote, kind="deposit", amount=100)
PaymentObligation.objects.create(quote=quote, kind="final_payment", amount=100)
invoice = start_deposit(payer, order.reference)["invoice"]
evidence = {"currency": "XTR", "total_amount": 100, "invoice_payload": invoice["payload"]}
assert handle_precheckout(payer, {**evidence, "id": "drill-deposit"})["ok"]
assert handle_successful_payment(payer, {**evidence, "telegram_payment_charge_id": "${charge}"}) is not None
order.refresh_from_db()
decline_order(order.pk, actor=manager, reviewed_version=order.version, correlation_key="${charge}")
work = OutboxWork.objects.get(work_type="refund", payload__order_reference=order.reference)
assert process_outbox_work(work.pk).status == "${index === 0 ? "completed" : "uncertain"}"
`, telegram);
    }
    await telegramControl({ mode: "success" });
  }

  async function settleAfterBackup() {
    const result = fixture.seed(`
import json
from access.models import Customer
from payments.models import PaymentAttempt, PaymentReceipt
from payments.services import handle_successful_payment
from django.utils import timezone

owner = Customer.objects.get(telegram_id=${owner})
payload = PaymentAttempt.objects.get(customer=owner, purpose="top_up").invoice_payload
assert handle_successful_payment(owner, {"currency": "XTR", "total_amount": 75, "invoice_payload": payload,
    "telegram_payment_charge_id": "${newCharge}"}) is not None
assert PaymentReceipt.objects.filter(telegram_payment_charge_id="${newCharge}").count() == 1
${inventory}
print(json.dumps({"records": records, "charge": {
    "id": "${newCharge}", "amount": 75, "date": int(timezone.now().timestamp()),
    "source": {"type": "user", "transaction_type": "invoice_payment", "user": {"id": ${owner}}, "invoice_payload": payload},
}}))
`, telegram);
    const { records, charge } = JSON.parse(String(result).trim().split("\n").at(-1)!);
    const expected = JSON.parse(readFileSync(baseline, "utf8"));
    writeFileSync(baseline, JSON.stringify({ ...expected, records }));
    await telegramControl({ starTransactions: [charge] });
  }

  async function resume(cutoff: string) {
    const { database, volumes: [, socket] } = fixture.isolation();
    const broker = `openscience-drill-broker-${randomUUID()}`;
    const backend = `openscience-drill-backend-${randomUUID()}`;
    const port = await freePort();
    const url = `http://127.0.0.1:${port}`;
    const observedBefore = await observation();
    const checksArgs = ["--actor", fixture.manager, "--cutoff", cutoff];
    let poller: ChildProcess | undefined;
    const manageEnv = {
      ...telegram, OPENSCIENCE_ENV: "restore", SECRET_KEY: "disposable-drill", ALLOWED_HOSTS: "127.0.0.1",
      DB_NAME: "restore", DB_USER: "restore", DB_PASSWORD: "", DB_HOST: "/var/run/postgresql", DB_PORT: "5432",
      PRIVATE_DOCUMENT_ROOT: "/var/lib/openscience/private-documents",
    };
    function app(args: string[], overrides: NodeJS.ProcessEnv = {}, detached = false) {
      const env = { ...manageEnv, ...overrides };
      return command("kiri", ["run", "--rm", "--pull=never", "--no-healthcheck", "--network=host",
        ...(detached ? ["--detach", "--name", backend] : []),
        "--mount", `type=volume,source=${socket},target=/var/run/postgresql`,
        "--mount", `type=bind,source=${join(fixture.workspace, "documents")},target=${manageEnv.PRIVATE_DOCUMENT_ROOT}`,
        ...Object.keys(env).flatMap((key) => ["--env", key]), fixture.image, "python", "manage.py", ...args],
      { env: { ...process.env, ...env }, timeout: 30_000 });
    }
    try {
      succeeded(command("kiri", ["run", "--rm", "--pull=never", "--detach", "--name", broker,
        "-p", "127.0.0.1::6379", "valkey/valkey:8-alpine", "valkey-server", "--appendonly", "no"]));
      const address = String(succeeded(command("kiri", ["port", broker, "6379/tcp"]))).trim();
      const brokerEnv = { CELERY_BROKER_URL: `redis://${address}/0` };
      const valkey = (...args: string[]) =>
        String(succeeded(command("kiri", ["exec", broker, "valkey-cli", "--raw", ...args]))).trim();
      const initialSize = valkey("DBSIZE");
      const replay = () => app(["replay_recovery", ...checksArgs], brokerEnv);
      const early = replay();
      const reconcile = (overrides: NodeJS.ProcessEnv = {}) => app(["reconcile_recovery", ...checksArgs], overrides);
      const historyFailure = reconcile({ TELEGRAM_BOT_USERNAME: "incorrect_drill_bot" });
      const first = JSON.parse(String(succeeded(reconcile())));
      const second = JSON.parse(String(succeeded(reconcile())));
      const stillReadOnly = fixture.query("SHOW transaction_read_only") === "on";
      const outgoingPaused = await observation();
      expect(outgoingPaused.refunds).toEqual(observedBefore.refunds);
      expect(outgoingPaused.messages).toEqual(observedBefore.messages);
      expect(outgoingPaused.documentUploads).toEqual(observedBefore.documentUploads);

      succeeded(command("kiri", ["exec", database, "psql", "-X", "-v", "ON_ERROR_STOP=1", "-U", "restore",
        "-d", "postgres", "-c", "ALTER DATABASE restore SET default_transaction_read_only = off"]));
      const runQueued = () => {
        const message = JSON.parse(valkey("RPOP", "celery"));
        expect(message.headers.task).toBe("outbox.process");
        const [[id]] = JSON.parse(Buffer.from(message.body, "base64").toString());
        expect(id).toBe(Number(fixture.query("SELECT id FROM outbox_outboxwork WHERE effect_key='drill-retry'")));
        succeeded(app(["shell", "-c", `from outbox.tasks import process_outbox; process_outbox(${id})`], brokerEnv));
      };
      succeeded(replay());
      await telegramControl({ mode: "rate_limit", retryAfter: 1 });
      runQueued();
      const retryWasRecorded = fixture.query(
        "SELECT (status='pending' AND attempt_count=1)::int FROM outbox_outboxwork WHERE effect_key='drill-retry'",
      ) === "1";
      await telegramControl({ mode: "success" });
      await delay(1_100);
      succeeded(replay());
      runQueued();
      const queueDrained = valkey("LLEN", "celery") === "0";

      const intact = Number(fixture.query("SELECT id FROM orders_filereference WHERE reference='intact'"));
      const deleted = Number(fixture.query("SELECT id FROM orders_filereference WHERE reference='deleted'"));
      const update = (id: number, sender: number, file: number) => ({
        update_id: id,
        callback_query: {
          id: String(id), from: { id: sender, first_name: "Synthetic", is_bot: false },
          chat_instance: "isolated-drill", data: `file:${file}`,
        },
      });
      await telegramControl({ updates: [
        update(921209011, owner, intact), update(921209012, stranger, intact), update(921209013, owner, deleted),
      ] });
      succeeded(app(["runserver", `127.0.0.1:${port}`, "--noreload"], brokerEnv, true));
      await expect.poll(async () => {
        try { await fetch(url); return true; } catch { return false; }
      }, { timeout: 10_000 }).toBe(true);
      poller = spawn(".venv/bin/python", ["-c", `
import asyncio, os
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
            poll_timeout=1, idle_delay=0.1).run_forever()

asyncio.run(run())
`], { env: { ...process.env, ...telegram, BOT_API_BASE_URL: url }, stdio: "ignore" });
      const status = (id: number) =>
        fixture.query(`SELECT result_status FROM access_updateinbox WHERE update_id=${id} AND completed_at IS NOT NULL`);
      const hasHeartbeat = () => fixture.query("SELECT count(*) FROM access_deploymentheartbeat WHERE component='poller'") === "1";
      await expect.poll(() => {
        const results = fixture.query(`SELECT string_agg(result_status::text, ',' ORDER BY update_id)
          FROM access_updateinbox WHERE update_id BETWEEN 921209011 AND 921209013 AND completed_at IS NOT NULL`);
        return [results, hasHeartbeat(), poller?.exitCode];
      }, { timeout: 30_000 }).toEqual(["200,404,409", true, null]);
      const after = await observation();
      const held = fixture.query(`SELECT count(*) FROM outbox_refundportion p JOIN outbox_outboxwork w ON w.id=p.work_id
        WHERE p.telegram_payment_charge_id='${heldCharge}' AND p.status='uncertain'
          AND w.status='uncertain' AND w.failure_reason='recovery_refund_unresolved'`) === "1";
      const receipts = Number(fixture.query(`SELECT count(*) FROM payments_paymentreceipt
        WHERE telegram_payment_charge_id IN ('${completedCharge}', '${heldCharge}', '${newCharge}')`));
      const expected = JSON.parse(readFileSync(baseline, "utf8"));
      const restoredRecords = String(succeeded(app(["shell", "-c", `
import json
${inventory}
print(json.dumps(records))
`]))).trim().split("\n").at(-1)!;
      const recovered = new Set<string>(JSON.parse(restoredRecords));
      const uploads = after.documentUploads.slice(observedBefore.documentUploads.length);
      const result = {
        refund: { before: refundSends(observedBefore, heldCharge), after: refundSends(after, heldCharge), held },
        lostRecords: expected.records.filter((record: string) => !recovered.has(record)).length,
        recordsCompared: expected.records.length as number,
        checks: {
          premature_replay_blocked: initialSize === "0" && early.status === 1 &&
            String(early.stderr).includes("Complete Stars reconciliation required") && stillReadOnly &&
            historyFailure.status === 1 && String(historyFailure.stderr).includes("history unresolved"),
          charge_reconciled_once: first.decisions.filter((row: { decision: string }) => row.decision === "receipt_recovered").length === 1 &&
            second.decisions.filter((row: { decision: string }) => row.decision === "receipt_verified").length === 1 &&
            receipts === 3 && fixture.query("SELECT sum(amount) FROM wallet_walletledgerentry") === "100",
          completed_refund_preserved: refundSends(observedBefore, completedCharge) === 1 &&
            refundSends(after, completedCharge) === 1 && fixture.query(`SELECT count(*) FROM outbox_refundportion
              WHERE telegram_payment_charge_id='${completedCharge}' AND status='completed'`) === "1",
          one_receiver_progressed: hasHeartbeat(),
          retries_drained: retryWasRecorded && queueDrained &&
            after.messages.filter((row: { text: string }) => row.text === notice).length === 1,
          paid_order_retrieved: status(921209011) === "200" && uploads.length === 1 &&
            uploads[0].chatId === String(owner) && createHash("sha256")
              .update(Buffer.from(uploads[0].contentBase64, "base64")).digest("hex") === expected.intactHash,
          other_customer_denied: status(921209012) === "404",
          deleted_download_denied: status(921209013) === "409",
        },
      };
      return { ...result, verifiedResumption: new Date().toISOString() };
    } finally {
      if (poller && poller.exitCode === null && poller.signalCode === null) {
        const stopped = new Promise((resolve) => poller.once("exit", resolve));
        if (poller.kill()) await stopped;
      }
      command("kiri", ["rm", "-f", backend, broker]);
      await telegramControl({ mode: "success", starTransactions: [], updates: [] });
    }
  }

  return { prepareCutover, settleAfterBackup, resume };
}
