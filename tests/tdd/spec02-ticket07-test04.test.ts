import pg from "pg";
import { expect, test } from "vitest";
import { runOutbox } from "../harness/outbox";
import { readHarnessState } from "../harness/state";

test("A refund timeout leaves its unresolved portion for reconciliation and lease expiry or restart cannot refund twice", async () => {
  const state = readHarnessState();
  const customerId = "840704";
  const reference = "opaque-order-840704";
  const effectKey = "refund:840704";
  const chargeId = "charge-840704";
  const fixedNow = "2027-01-01T13:00:00Z";

  const control = await fetch(`${state.telegramApiBaseUrl}/__control`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({}),
  });
  expect(control.status).toBe(200);
  const setClock = (now: unknown) =>
    fetch(`${state.telegramApiBaseUrl}/__control/clock`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ now }),
    });
  const setTelegram = (body: Record<string, unknown>) =>
    fetch(`${state.telegramApiBaseUrl}/__control/telegram`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  const controlState = async () =>
    (await fetch(`${state.telegramApiBaseUrl}/__control`)).json();
  expect((await setClock(fixedNow)).status).toBe(200);

  const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${state.botApiToken}`,
      "Content-Type": "application/json",
      "X-Telegram-Sender-Id": customerId,
      "Idempotency-Key": "start-840704",
    },
    body: JSON.stringify({
      display_name: `مشتری ${customerId}`,
      chat_type: "private",
      kind: "message",
      text: "/start",
    }),
  });
  expect(response.status).toBe(200);

  const client = new pg.Client({
    host: state.database.host,
    port: state.database.port,
    database: state.database.name,
    user: state.database.user,
    password: state.database.password,
  });
  await client.connect();
  try {
    const customer = await client.query(
      "SELECT id::int AS id FROM access_customer WHERE telegram_id = $1",
      [customerId],
    );
    await client.query(
      "INSERT INTO orders_order (customer_id, reference, title, researcher_name, state, offering, version) VALUES ($1, $2, $3, $4, $5, $6, $7)",
      [
        customer.rows[0].id,
        reference,
        "عنوان اولیه 840704",
        "",
        "awaiting_review",
        "thesis_proposal",
        1,
      ],
    );
    await client.query(
      "UPDATE outbox_outboxwork SET completed_at = NOW() WHERE completed_at IS NULL AND effect_key NOT LIKE '%840704%'",
    );

    const example = await runOutbox([
      "example",
      "--work-type",
      "refund",
      "--effect-key",
      effectKey,
      "--target-version",
      "2",
      "--order-reference",
      reference,
      "--new-title",
      "عنوان بازگشت 840704",
      "--payload",
      JSON.stringify({
        telegram_id: Number(customerId),
        telegram_payment_charge_id: chargeId,
      }),
    ]);
    expect(example.code, example.stderr).toBe(0);
    const workId = JSON.parse(example.stdout).work_id as number;

    const queueUrl = `${state.telegramApiBaseUrl}/__valkey/enqueue`;
    expect(
      (
        await runOutbox([
          "dispatch",
          "--queue-url",
          queueUrl,
          "--lease-seconds",
          "60",
        ])
      ).code,
    ).toBe(0);
    expect(
      (await setTelegram({ mode: "drop_after_act" })).status,
    ).toBe(200);
    const firstWorker = await runOutbox([
      "worker",
      "--work-id",
      String(workId),
    ]);
    expect(firstWorker.code, firstWorker.stderr).toBe(0);
    let telegram = await controlState();
    expect(telegram.refunds).toHaveLength(1);
    expect(telegram.refunds[0]).toMatchObject({
      userId: customerId,
      telegramPaymentChargeId: chargeId,
    });

    const row = await client.query(
      `SELECT status, outcome, attempt_count, completed_at, lease_expires_at, claim_token
       FROM outbox_outboxwork WHERE id = $1`,
      [workId],
    );
    expect(row.rows[0].status).toBe("uncertain");
    expect(row.rows[0].outcome).toMatchObject({ state: "uncertain" });
    expect(row.rows[0].completed_at).toBeNull();
    expect(row.rows[0].lease_expires_at).toBeNull();
    expect(row.rows[0].claim_token).toBeNull();

    const portion = await client.query(
      `SELECT portion_key, telegram_payment_charge_id, status
       FROM outbox_refundportion WHERE work_id = $1`,
      [workId],
    );
    expect(portion.rows).toEqual([
      {
        portion_key: chargeId,
        telegram_payment_charge_id: chargeId,
        status: "uncertain",
      },
    ]);

    const manager = await runOutbox([
      "manager-session",
      "--username",
      "manager-840704",
    ]);
    expect(manager.code, manager.stderr).toBe(0);
    const { sessionid } = JSON.parse(manager.stdout) as { sessionid: string };
    const workList = await fetch(
      `${state.baseUrl}/admin/outbox/outboxwork/?q=${encodeURIComponent("840704")}`,
      { headers: { Cookie: `sessionid=${sessionid}` } },
    );
    const html = await workList.text();
    expect(workList.status, html.slice(0, 500)).toBe(200);
    expect(html).toContain(effectKey);
    expect(html).toContain(chargeId);
    expect(html.toLowerCase()).toContain("uncertain");

    await fetch(`${state.telegramApiBaseUrl}/__control/queue`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ clear: true }),
    });
    expect((await setClock("2027-01-01T14:00:00Z")).status).toBe(200);
    const dispatchAfterExpiry = await runOutbox([
      "dispatch",
      "--queue-url",
      queueUrl,
      "--lease-seconds",
      "60",
    ]);
    expect(dispatchAfterExpiry.code, dispatchAfterExpiry.stderr).toBe(0);
    telegram = await controlState();
    expect(telegram.queue).toEqual([{ work_id: workId }]);

    const restart = await fetch(
      `${state.telegramApiBaseUrl}/__control/restart-server`,
      { method: "POST" },
    );
    expect(restart.status).toBe(200);

    const replayWorker = await runOutbox([
      "worker",
      "--work-id",
      String(workId),
    ]);
    expect(replayWorker.code, replayWorker.stderr).toBe(0);
    telegram = await controlState();
    expect(telegram.refunds).toHaveLength(1);

    const after = await client.query(
      `SELECT status, outcome, attempt_count, completed_at, lease_expires_at, claim_token
       FROM outbox_outboxwork WHERE id = $1`,
      [workId],
    );
    expect(after.rows[0]).toEqual(row.rows[0]);
    const portionAfter = await client.query(
      `SELECT portion_key, status FROM outbox_refundportion WHERE work_id = $1`,
      [workId],
    );
    expect(portionAfter.rows).toEqual([
      { portion_key: chargeId, status: "uncertain" },
    ]);
  } finally {
    await client.query(
      "DELETE FROM outbox_refundportion WHERE work_id IN (SELECT id FROM outbox_outboxwork WHERE effect_key LIKE '%840704%')",
    );
    await client.query(
      "DELETE FROM outbox_outboxwork WHERE effect_key LIKE '%840704%'",
    );
    await client.end();
    await setTelegram({ mode: "success" });
    await setClock(null);
  }
}, 30_000);
