import pg from "pg";
import { expect, test } from "vitest";
import { runOutbox, startOutbox } from "../harness/outbox";
import { readHarnessState } from "../harness/state";

test("An expired worker cannot overwrite a newer completed outcome", async () => {
  const state = readHarnessState();
  const customerId = "830603";
  const reference = "opaque-order-830603";
  const retryKey = "retry-830603-edit";
  const fixedNow = "2026-12-31T12:00:00Z";
  const sendDelayMs = 1500;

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
  let slowWorker: ReturnType<typeof startOutbox> | undefined;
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
        "عنوان اولیه 830603",
        "",
        "awaiting_review",
        "thesis_proposal",
        4,
      ],
    );
    const edit = await sendUpdate({
      kind: "callback",
      text: `edit_title:${reference}:4`,
      title: "عنوان ویرایش‌شده 830603",
    });
    expect(edit.status).toBe(200);
    workId = edit.body.pending_work_ids[0];
    await client.query(
      "UPDATE outbox_outboxwork SET completed_at = NOW() WHERE completed_at IS NULL AND effect_key NOT LIKE '%830603%'",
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
    slowWorker = startOutbox(["worker", "--work-id", String(workId)]);
    const deadline = Date.now() + 5000;
    while (
      (await controlState()).inFlight < 1 &&
      Date.now() < deadline
    ) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect((await controlState()).inFlight).toBe(1);

    expect((await setClock("2026-12-31T12:01:01Z")).status).toBe(200);
    expect((await setTelegram({ sendDelayMs: 0 })).status).toBe(200);
    const recovery = await runOutbox([
      "worker",
      "--work-id",
      String(workId),
    ]);
    expect(recovery.code, recovery.stderr).toBe(0);

    const newer = await client.query(
      `SELECT attempt_count, completed_at, outcome
       FROM outbox_outboxwork WHERE id = $1`,
      [workId],
    );
    expect(newer.rows[0].attempt_count).toBe(1);
    expect(new Date(newer.rows[0].completed_at).toISOString()).toBe(
      "2026-12-31T12:01:01.000Z",
    );
    expect(newer.rows[0].outcome).toMatchObject({
      state: "succeeded",
      action: "send_message",
      response: {
        ok: true,
        result: { message_id: 1 },
      },
    });

    const slowResult = await slowWorker.done;
    slowWorker = undefined;
    expect(slowResult.code, slowResult.stderr).toBe(0);

    const afterStale = await client.query(
      `SELECT attempt_count, completed_at, outcome
       FROM outbox_outboxwork WHERE id = $1`,
      [workId],
    );
    expect(afterStale.rows[0]).toEqual(newer.rows[0]);
    const messages = await controlState();
    expect(messages.messages).toHaveLength(2);
  } finally {
    if (slowWorker && slowWorker.child.exitCode === null) {
      slowWorker.child.kill("SIGKILL");
      await slowWorker.done.catch(() => {});
    }
    if (workId !== undefined) {
      await client.query(
        "DELETE FROM outbox_outboxwork WHERE effect_key LIKE '%830603%'",
      );
    }
    await client.end();
    await setTelegram({ sendDelayMs: 0 });
    await setClock(null);
  }
}, 30_000);
