import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import { expect, test } from "vitest";
import { runOutbox } from "../harness/outbox";
import { readHarnessState } from "../harness/state";

test("Two outbox jobs submit after startup and its first dispatch cycle, complete through Valkey and survive a server recreation with the private file", async () => {
  const state = readHarnessState();
  const customerId = "120104";
  const reference = "deploy-order-120104";
  const fixedNow = "2027-01-02T10:00:00Z";

  expect(
    (
      await fetch(`${state.telegramApiBaseUrl}/__control`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      })
    ).status,
  ).toBe(200);
  expect(
    (
      await fetch(`${state.telegramApiBaseUrl}/__control/clock`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ now: fixedNow }),
      })
    ).status,
  ).toBe(200);

  const start = await fetch(`${state.baseUrl}/private/v1/updates/`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${state.botApiToken}`,
      "Content-Type": "application/json",
      "X-Telegram-Sender-Id": customerId,
      "Idempotency-Key": "start-120104",
    },
    body: JSON.stringify({
      display_name: "Deployment Customer 120104",
      chat_type: "private",
      kind: "message",
      text: "/start",
    }),
  });
  expect(start.status).toBe(200);

  const client = new pg.Client({ ...state.database });
  await client.connect();
  const queueUrl = `${state.telegramApiBaseUrl}/__valkey/enqueue`;
  const readQueue = async () =>
    (
      (await (await fetch(`${state.telegramApiBaseUrl}/__control`)).json()) as {
        queue: Array<{ work_id: number }>;
      }
    ).queue;
  const createNotification = async (
    step: number,
    text: string,
  ): Promise<number> => {
    const result = await runOutbox([
      "example",
      "--work-type",
      "notification",
      "--effect-key",
      `deploy:notification:${customerId}:${step}`,
      "--target-version",
      String(step),
      "--order-reference",
      reference,
      "--new-title",
      `Deployment order ${step}`,
      "--payload",
      JSON.stringify({ telegram_id: Number(customerId), text }),
    ]);
    expect(result.code, result.stderr).toBe(0);
    return (JSON.parse(result.stdout) as { work_id: number }).work_id as number;
  };
  const dispatch = async () => {
    const result = await runOutbox([
      "dispatch",
      "--queue-url",
      queueUrl,
      "--lease-seconds",
      "60",
    ]);
    expect(result.code, result.stderr).toBe(0);
  };
  const work = async (workId: number) => {
    const result = await runOutbox(["worker", "--work-id", String(workId)]);
    expect(result.code, result.stderr).toBe(0);
    return JSON.parse(result.stdout) as {
      work_id: number;
      completed: boolean;
      status: string;
    };
  };
  const messages = async () =>
    (
      (await (await fetch(`${state.telegramApiBaseUrl}/__control`)).json()) as {
        messages: Array<{ chatId: string; text: string }>;
      }
    ).messages;

  try {
    const customer = await client.query(
      "SELECT id::int AS id FROM access_customer WHERE telegram_id = $1",
      [customerId],
    );
    expect(customer.rows).toHaveLength(1);
    await client.query(
      "INSERT INTO orders_order (customer_id, reference, title, researcher_name, state, offering, version) VALUES ($1, $2, $3, $4, $5, $6, $7)",
      [
        customer.rows[0].id,
        reference,
        "Deployment order 0",
        "",
        "awaiting_review",
        "thesis_proposal",
        0,
      ],
    );

    const firstId = await createNotification(1, "Deployment job one 120104");
    await dispatch();
    expect(await readQueue()).toEqual([{ work_id: firstId }]);
    expect(await work(firstId)).toEqual({
      work_id: firstId,
      completed: true,
      status: "completed",
    });

    const secondId = await createNotification(2, "Deployment job two 120104");
    await dispatch();
    expect(await readQueue()).toEqual([
      { work_id: firstId },
      { work_id: secondId },
    ]);
    expect(await work(secondId)).toEqual({
      work_id: secondId,
      completed: true,
      status: "completed",
    });
    const sent = await messages();
    expect(sent.map((message) => message.text)).toEqual(
      expect.arrayContaining([
        "Deployment job one 120104",
        "Deployment job two 120104",
      ]),
    );

    const completed = await client.query(
      "SELECT status, outcome, completed_at FROM outbox_outboxwork WHERE id = ANY($1) ORDER BY id",
      [[firstId, secondId]],
    );
    expect(completed.rows).toHaveLength(2);
    for (const row of completed.rows) {
      expect(row.status).toBe("completed");
      expect(row.completed_at).not.toBeNull();
      expect(row.outcome).toMatchObject({
        state: "succeeded",
        action: "send_message",
      });
    }

    mkdirSync(state.privateDocumentRoot, { recursive: true });
    const storedPath = join(state.privateDocumentRoot, "retained-120104.bin");
    const bytes = Buffer.from("retained-private-bytes-120104", "utf8");
    writeFileSync(storedPath, bytes);
    const checksum = createHash("sha256").update(bytes).digest("hex");

    const restart = await fetch(
      `${state.telegramApiBaseUrl}/__control/restart-server?wallet=test`,
      { method: "POST" },
    );
    expect(restart.status).toBe(200);

    const record = await client.query(
      "SELECT title, version FROM orders_order WHERE reference = $1",
      [reference],
    );
    expect(record.rows).toEqual([
      { title: "Deployment order 2", version: 2 },
    ]);
    const retained = readFileSync(storedPath);
    expect(retained).toEqual(bytes);
    expect(createHash("sha256").update(retained).digest("hex")).toBe(checksum);
    const afterRestart = await client.query(
      "SELECT status, outcome, completed_at FROM outbox_outboxwork WHERE id = ANY($1) ORDER BY id",
      [[firstId, secondId]],
    );
    expect(afterRestart.rows).toEqual(completed.rows);
  } finally {
    await client
      .query("DELETE FROM outbox_outboxwork WHERE effect_key LIKE $1", [
        `deploy:notification:${customerId}:%`,
      ])
      .catch(() => {});
    await client
      .query("DELETE FROM orders_order WHERE reference = $1", [reference])
      .catch(() => {});
    await client
      .query("DELETE FROM access_customer WHERE telegram_id = $1", [customerId])
      .catch(() => {});
    await client.end();
    await fetch(`${state.telegramApiBaseUrl}/__control/clock`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ now: null }),
    });
  }
}, 60_000);
