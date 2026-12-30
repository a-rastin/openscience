import pg from "pg";
import { expect, test } from "vitest";
import { runOutbox, startOutbox, type RunningOutbox } from "../harness/outbox";
import { readHarnessState } from "../harness/state";

test("A stopped worker recovers after lease expiry while competing deliveries cannot both claim the same due ID", async () => {
  const state = readHarnessState();
  const customerId = "830602";
  const reference = "opaque-order-830602";
  const retryKey = "retry-830602-edit";
  const fixedNow = "2026-12-31T11:00:00Z";
  const sendDelayMs = 2000;
  const running: RunningOutbox[] = [];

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

  const sendUpdate = async (body: Record<string, unknown>) => {
    const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${state.botApiToken}`,
        "Content-Type": "application/json",
        "X-Telegram-Sender-Id": customerId,
        "Idempotency-Key": retryKey,
      },
      body: JSON.stringify({
        display_name: `مشتری ${customerId}`,
        chat_type: "private",
        ...body,
      }),
    });
    return { status: response.status, body: await response.json() };
  };

  expect(
    (await sendUpdate({ kind: "message", text: "/start" })).status,
  ).toBe(200);

  const client = new pg.Client({
    host: state.database.host,
    port: state.database.port,
    database: state.database.name,
    user: state.database.user,
    password: state.database.password,
  });
  await client.connect();
  let workId: number | undefined;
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
        "عنوان اولیه 830602",
        "",
        "awaiting_review",
        "thesis_proposal",
        4,
      ],
    );
    const edit = await sendUpdate({
      kind: "callback",
      text: `edit_title:${reference}:4`,
      title: "عنوان ویرایش‌شده 830602",
    });
    expect(edit.status).toBe(200);
    workId = edit.body.pending_work_ids[0];
    expect(Number.isInteger(workId)).toBe(true);
    await client.query(
      "UPDATE outbox_outboxwork SET completed_at = NOW() WHERE completed_at IS NULL AND effect_key NOT LIKE '%830602%'",
    );

    const dispatch = await runOutbox([
      "dispatch",
      "--queue-url",
      `${state.telegramApiBaseUrl}/__valkey/enqueue`,
      "--lease-seconds",
      "60",
    ]);
    expect(dispatch.code, dispatch.stderr).toBe(0);

    expect((await setTelegram({ sendDelayMs })).status).toBe(200);
    const firstWorker = startOutbox([
      "worker",
      "--work-id",
      String(workId),
    ]);
    running.push(firstWorker);

    const deadline = Date.now() + 5000;
    while (
      (await controlState()).inFlight < 1 &&
      Date.now() < deadline
    ) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    const acting = await controlState();
    expect(acting.inFlight).toBe(1);
    expect(acting.messages).toEqual([]);

    const started = Date.now();
    const competing = await runOutbox([
      "worker",
      "--work-id",
      String(workId),
    ]);
    expect(competing.code, competing.stderr).toBe(0);
    expect(Date.now() - started).toBeLessThan(sendDelayMs / 2);
    const afterCompeting = await controlState();
    expect(afterCompeting.inFlight).toBe(1);
    expect(afterCompeting.messages).toEqual([]);

    firstWorker.child.kill("SIGKILL");
    const stopped = await firstWorker.done;
    expect(stopped.code).not.toBe(0);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect((await controlState()).inFlight).toBe(0);
    expect((await controlState()).messages).toEqual([]);

    expect((await setTelegram({ sendDelayMs: 0 })).status).toBe(200);
    const beforeExpiry = await runOutbox([
      "worker",
      "--work-id",
      String(workId),
    ]);
    expect(beforeExpiry.code, beforeExpiry.stderr).toBe(0);
    expect((await controlState()).messages).toEqual([]);
    const stillPending = await client.query(
      `SELECT attempt_count, completed_at, lease_expires_at
       FROM outbox_outboxwork WHERE id = $1`,
      [workId],
    );
    expect(stillPending.rows[0].attempt_count).toBe(0);
    expect(stillPending.rows[0].completed_at).toBeNull();
    expect(new Date(stillPending.rows[0].lease_expires_at).toISOString()).toBe(
      "2026-12-31T11:01:00.000Z",
    );

    await fetch(`${state.telegramApiBaseUrl}/__control/queue`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ clear: true }),
    });
    expect((await setClock("2026-12-31T11:01:01Z")).status).toBe(200);
    const recoveredDispatch = await runOutbox([
      "dispatch",
      "--queue-url",
      `${state.telegramApiBaseUrl}/__valkey/enqueue`,
      "--lease-seconds",
      "60",
    ]);
    expect(recoveredDispatch.code, recoveredDispatch.stderr).toBe(0);
    const queued = await controlState();
    expect(queued.queue).toEqual([{ work_id: workId }]);

    const recoveryWorker = await runOutbox([
      "worker",
      "--work-id",
      String(workId),
    ]);
    expect(recoveryWorker.code, recoveryWorker.stderr).toBe(0);
    const afterRecovery = await controlState();
    expect(afterRecovery.messages).toHaveLength(1);
    expect(afterRecovery.messages[0].chatId).toBe(customerId);
    expect(afterRecovery.messages[0].text).toContain("عنوان ویرایش‌شده 830602");

    const completed = await client.query(
      `SELECT attempt_count, completed_at, lease_expires_at
       FROM outbox_outboxwork WHERE id = $1`,
      [workId],
    );
    expect(completed.rows[0].attempt_count).toBe(1);
    expect(new Date(completed.rows[0].completed_at).toISOString()).toBe(
      "2026-12-31T11:01:01.000Z",
    );
    expect(completed.rows[0].lease_expires_at).toBeNull();
  } finally {
    for (const child of running) {
      if (child.child.exitCode === null) child.child.kill("SIGKILL");
      await child.done.catch(() => {});
    }
    if (workId !== undefined) {
      await client.query(
        "DELETE FROM outbox_outboxwork WHERE effect_key LIKE '%830602%'",
      );
    }
    await client.end();
    await setTelegram({ sendDelayMs: 0 });
    await setClock(null);
  }
}, 40_000);
