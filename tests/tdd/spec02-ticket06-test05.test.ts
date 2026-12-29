import pg from "pg";
import { expect, test } from "vitest";
import { runOutbox } from "../harness/outbox";
import { readHarnessState } from "../harness/state";

test("Recovery after a recorded outcome finishes without another external call", async () => {
  const state = readHarnessState();
  const customerId = "830605";
  const reference = "opaque-order-830605";
  const effectKey = "refund:830605";
  const fixedNow = "2026-12-31T14:00:00Z";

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
  const controlState = async () =>
    (await fetch(`${state.telegramApiBaseUrl}/__control`)).json();
  expect((await setClock(fixedNow)).status).toBe(200);

  const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${state.botApiToken}`,
      "Content-Type": "application/json",
      "X-Telegram-Sender-Id": customerId,
      "Idempotency-Key": "start-830605",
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
        "عنوان اولیه 830605",
        "",
        "awaiting_review",
        "thesis_proposal",
        1,
      ],
    );
    await client.query(
      "UPDATE outbox_outboxwork SET completed_at = NOW() WHERE completed_at IS NULL AND effect_key NOT LIKE '%830605%'",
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
      "عنوان اولیه 830605",
      "--payload",
      JSON.stringify({
        telegram_id: Number(customerId),
        telegram_payment_charge_id: "charge-830605",
      }),
    ]);
    expect(example.code, example.stderr).toBe(0);
    const workId = JSON.parse(example.stdout).work_id as number;

    const dispatch = await runOutbox([
      "dispatch",
      "--queue-url",
      `${state.telegramApiBaseUrl}/__valkey/enqueue`,
      "--lease-seconds",
      "60",
    ]);
    expect(dispatch.code, dispatch.stderr).toBe(0);

    const interrupted = await runOutbox([
      "worker",
      "--work-id",
      String(workId),
      "--interrupt-after-outcome",
    ]);
    expect(interrupted.code).not.toBe(0);
    const afterInterrupt = await controlState();
    expect(afterInterrupt.refunds).toHaveLength(1);
    expect(afterInterrupt.refunds[0]).toMatchObject({
      userId: customerId,
      telegramPaymentChargeId: "charge-830605",
    });

    const saved = await client.query(
      `SELECT status, outcome, attempt_count, completed_at, lease_expires_at
       FROM outbox_outboxwork WHERE id = $1`,
      [workId],
    );
    expect(saved.rows[0].status).toBe("pending");
    expect(saved.rows[0].attempt_count).toBe(0);
    expect(saved.rows[0].completed_at).toBeNull();
    expect(new Date(saved.rows[0].lease_expires_at).toISOString()).toBe(
      "2026-12-31T14:01:00.000Z",
    );
    expect(saved.rows[0].outcome).toMatchObject({
      state: "succeeded",
      action: "refund_stars",
      response: { ok: true },
    });

    await fetch(`${state.telegramApiBaseUrl}/__control/queue`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ clear: true }),
    });
    expect((await setClock("2026-12-31T14:01:01Z")).status).toBe(200);
    const recoveryDispatch = await runOutbox([
      "dispatch",
      "--queue-url",
      `${state.telegramApiBaseUrl}/__valkey/enqueue`,
      "--lease-seconds",
      "60",
    ]);
    expect(recoveryDispatch.code, recoveryDispatch.stderr).toBe(0);
    const queued = await controlState();
    expect(queued.queue).toEqual([{ work_id: workId }]);

    const recovery = await runOutbox([
      "worker",
      "--work-id",
      String(workId),
    ]);
    expect(recovery.code, recovery.stderr).toBe(0);
    const afterRecovery = await controlState();
    expect(afterRecovery.refunds).toHaveLength(1);

    const completed = await client.query(
      `SELECT status, outcome, attempt_count, completed_at, lease_expires_at
       FROM outbox_outboxwork WHERE id = $1`,
      [workId],
    );
    expect(completed.rows[0].status).toBe("completed");
    expect(completed.rows[0].attempt_count).toBe(1);
    expect(completed.rows[0].lease_expires_at).toBeNull();
    expect(new Date(completed.rows[0].completed_at).toISOString()).toBe(
      "2026-12-31T14:01:01.000Z",
    );
    expect(completed.rows[0].outcome).toEqual(saved.rows[0].outcome);
  } finally {
    await client.query(
      "DELETE FROM outbox_refundportion WHERE work_id IN (SELECT id FROM outbox_outboxwork WHERE effect_key LIKE '%830605%')",
    );
    await client.query(
      "DELETE FROM outbox_outboxwork WHERE effect_key LIKE '%830605%'",
    );
    await client.end();
    await setClock(null);
  }
}, 30_000);
