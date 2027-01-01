import { randomUUID } from "node:crypto";
import pg from "pg";
import { expect, test } from "vitest";
import { command, succeeded } from "../harness/backup";
import { runOutbox } from "../harness/outbox";
import { readHarnessState } from "../harness/state";
import { recoveryCommand, recoveryCommandWithEnv, recoveryCutoff, recoveryHistory, recoveryManager, recoveryUpdate } from "../harness/payment-recovery";

test("Recovery rebuilds pending Inbox and Outbox work from PostgreSQL into an empty broker", async () => {
  const actor = "recovery-ticket08-test06";
  const name = `openscience-valkey-${randomUUID()}`;
  const payer = 92120809;
  const departed = 92120810;
  const state = readHarnessState();
  const setMembership = (status: string) => fetch(`${state.telegramApiBaseUrl}/__control`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ memberships: { [departed]: { status } } }),
  });
  const database = new pg.Client({ ...state.database, database: state.database.name });
  await database.connect();
  try {
    await recoveryManager(actor);
    const seed = await recoveryCommand("shell", "-c", `
from datetime import timedelta
from django.utils import timezone
from access.models import Customer, UpdateInbox
from orders.models import Order, FileReference, DocumentDeletion
from outbox.models import OutboxWork

now = timezone.now()
payer = Customer.objects.create(telegram_id=${payer})
departed = Customer.objects.create(telegram_id=${departed})
for customer in [payer, departed]:
    UpdateInbox.objects.create(update_id=customer.telegram_id * 10, customer=customer,
        sender_id=customer.telegram_id, payload={"kind": "message", "text": "/start", "chat_type": "private"})
UpdateInbox.objects.create(update_id=payer.telegram_id * 10 + 1, customer=payer,
    sender_id=departed.telegram_id, payload={"kind": "message", "text": "/start", "chat_type": "private"})
order = Order.objects.create(customer=payer, reference="rebuild-order-08", version=1)
doc = FileReference.objects.create(order=order, reference="rebuild-deleted-08", storage_path="/private/deleted",
    checksum="fixture", size=10, available=False)
DocumentDeletion.objects.create(file_reference=doc, deleted_at=now)
due = now - timedelta(days=1)
notify = {"telegram_id": payer.telegram_id, "text": "Recovery notice 08"}
OutboxWork.objects.create(work_type="notification", effect_key="rebuild-08-notice", target_version=1,
    payload=notify, next_retry_at=due, lease_expires_at=due, claim_token="abandoned-claim")
OutboxWork.objects.create(work_type="notification", effect_key="rebuild-08-complete", target_version=1,
    payload=notify, next_retry_at=due, status="completed", completed_at=now)
OutboxWork.objects.create(work_type="document_mirror", effect_key="rebuild-08-deleted", target_version=1,
    payload={"order_reference": order.reference, "document_reference": doc.reference}, next_retry_at=due)
OutboxWork.objects.create(work_type="refund", effect_key="rebuild-08-refund", target_version=1,
    payload={"telegram_id": departed.telegram_id, "telegram_payment_charge_id": "rebuild-08-refund", "amount": 75},
    next_retry_at=due)
`);
    expect(seed.code, seed.stderr).toBe(0);
    const ids = Object.fromEntries((await database.query(
      "SELECT effect_key, id::int FROM outbox_outboxwork WHERE effect_key LIKE 'rebuild-08-%'",
    )).rows.map((row) => [row.effect_key, row.id]));
    expect((await setMembership("left")).ok).toBe(true);
    await recoveryHistory([]);
    succeeded(command("kiri", ["run", "--rm", "--pull=never", "--detach", "--name", name,
      "-p", "127.0.0.1::6379", "valkey/valkey:8-alpine", "valkey-server", "--appendonly", "no"]));
    const address = String(succeeded(command("kiri", ["port", name, "6379/tcp"]))).trim();
    expect(address).toMatch(/^127\.0\.0\.1:\d+$/);
    const valkey = (...args: string[]) => String(succeeded(command("kiri", ["exec", name, "valkey-cli", ...args]))).trim();
    expect(valkey("PING")).toBe("PONG");
    expect(valkey("DBSIZE")).toBe("0");

    const replay = () => recoveryCommandWithEnv({ CELERY_BROKER_URL: `redis://${address}/0` },
      "replay_recovery", "--actor", actor, "--cutoff", recoveryCutoff);
    const before = await replay();
    expect(before.code).toBe(1);
    expect(before.stderr).toContain("Complete Stars reconciliation required");
    expect(valkey("DBSIZE")).toBe("0");

    const reconcile = await recoveryCommand("reconcile_recovery", "--actor", actor, "--cutoff", recoveryCutoff);
    expect(reconcile.code, reconcile.stderr).toBe(0);
    const result = await replay();
    expect(result.code, result.stderr).toBe(0);
    expect((await database.query(
      "SELECT result_status FROM access_updateinbox WHERE update_id=ANY($1) ORDER BY update_id",
      [[payer * 10, payer * 10 + 1, departed * 10]],
    )).rows).toEqual([{ result_status: 200 }, { result_status: 403 }, { result_status: 403 }]);

    const jobs = valkey("--raw", "LRANGE", "celery", "0", "-1").split("\n").filter(Boolean).map((line) =>
      JSON.parse(Buffer.from(JSON.parse(line).body, "base64").toString())[0][0],
    );
    expect(jobs).toEqual(expect.arrayContaining([ids["rebuild-08-notice"], ids["rebuild-08-deleted"]]));
    expect(jobs).not.toContain(ids["rebuild-08-refund"]);
    expect(jobs).not.toContain(ids["rebuild-08-complete"]);
    for (const key of ["rebuild-08-notice", "rebuild-08-deleted", "rebuild-08-notice"]) {
      const worker = await runOutbox(["worker", "--work-id", String(ids[key])]);
      expect(worker.code, worker.stderr).toBe(0);
      expect(JSON.parse(worker.stdout)).toMatchObject({
        status: key.endsWith("deleted") ? "skipped" : "completed",
      });
    }
    const observed = await (await fetch(`${state.telegramApiBaseUrl}/__control`)).json();
    expect(observed.messages.filter((message: { text: string }) => message.text === "Recovery notice 08")).toHaveLength(1);
    expect(await recoveryUpdate(payer, { kind: "message", text: "/start" }, payer * 10))
      .toMatchObject({ status: 200 });
  } finally {
    command("kiri", ["rm", "-f", name]);
    await setMembership("member");
    await database.end();
  }
}, 60_000);
