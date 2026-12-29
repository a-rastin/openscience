import pg from "pg";
import { expect, test } from "vitest";
import { runOutbox } from "../harness/outbox";
import { readHarnessState } from "../harness/state";

test("Each work type commits one durable obligation and rollback leaves neither change nor work", async () => {
  const state = readHarnessState();
  const customerId = "830501";
  const reference = "opaque-order-830501";
  const fixedNow = "2026-12-30T10:00:00Z";

  const control = await fetch(`${state.telegramApiBaseUrl}/__control`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({}),
  });
  expect(control.status).toBe(200);
  const clock = await fetch(
    `${state.telegramApiBaseUrl}/__control/clock`,
    {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ now: fixedNow }),
    },
  );
  expect(clock.status).toBe(200);

  const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${state.botApiToken}`,
      "Content-Type": "application/json",
      "X-Telegram-Sender-Id": customerId,
      "Idempotency-Key": "start-830501",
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
      "SELECT id FROM access_customer WHERE telegram_id = $1",
      [customerId],
    );
    expect(customer.rows).toHaveLength(1);
    await client.query(
      "INSERT INTO orders_order (customer_id, reference, title, researcher_name, state, offering, version) VALUES ($1, $2, $3, $4, $5, $6, $7)",
      [customer.rows[0].id, reference, "عنوان اولیه", "", "awaiting_review", "thesis_proposal", 1],
    );

    const payload = JSON.stringify({
      document_bytes: "PRIVATE-DOC-BYTES-830501",
      payment_payload: { secret: "PAYMENT-SECRET-830501" },
    });
    const workTypes = [
      "notification",
      "document_mirror",
      "file_release",
      "refund",
    ];

    for (const [index, workType] of workTypes.entries()) {
      const targetVersion = index + 2;
      const effectKey = `example:${workType}:${customerId}`;
      const result = await runOutbox([
        "example",
        "--work-type",
        workType,
        "--effect-key",
        effectKey,
        "--target-version",
        String(targetVersion),
        "--order-reference",
        reference,
        "--new-title",
        `عنوان ${workType}`,
        "--payload",
        payload,
      ]);
      expect(result.code, result.stderr).toBe(0);
      const output = JSON.parse(result.stdout);
      expect(output.order_version).toBe(targetVersion);

      const rows = await client.query(
        `SELECT id::int AS id, work_type, effect_key, target_version, attempt_count,
                next_retry_at, lease_expires_at, completed_at
         FROM outbox_outboxwork WHERE effect_key = $1`,
        [effectKey],
      );
      expect(rows.rows).toHaveLength(1);
      expect(rows.rows[0]).toMatchObject({
        id: output.work_id,
        work_type: workType,
        effect_key: effectKey,
        target_version: targetVersion,
        attempt_count: 0,
        lease_expires_at: null,
        completed_at: null,
      });
      expect(new Date(rows.rows[0].next_retry_at).toISOString()).toBe(
        new Date(fixedNow).toISOString(),
      );
    }

    const repeated = await runOutbox([
      "example",
      "--work-type",
      "notification",
      "--effect-key",
      `repeat:${customerId}`,
      "--target-version",
      "20",
      "--order-reference",
      reference,
      "--new-title",
      "عنوان تکرار",
      "--payload",
      payload,
      "--repeat-obligation",
    ]);
    expect(repeated.code, repeated.stderr).toBe(0);
    const repeatedOutput = JSON.parse(repeated.stdout);
    expect(repeatedOutput.duplicate_id).toBe(repeatedOutput.work_id);
    expect(repeatedOutput.outbox_count).toBe(1);

    const beforeRollback = (
      await client.query(
        "SELECT title, version FROM orders_order WHERE reference = $1",
        [reference],
      )
    ).rows[0];
    const rollback = await runOutbox([
      "example",
      "--work-type",
      "refund",
      "--effect-key",
      `rollback:${customerId}`,
      "--target-version",
      "21",
      "--order-reference",
      reference,
      "--new-title",
      "عنوان برگشت‌خورده",
      "--payload",
      payload,
      "--rollback",
    ]);
    expect(rollback.code).not.toBe(0);
    const afterRollback = (
      await client.query(
        "SELECT title, version FROM orders_order WHERE reference = $1",
        [reference],
      )
    ).rows[0];
    expect(afterRollback).toEqual(beforeRollback);
    const rollbackWork = await client.query(
      "SELECT count(*)::int AS count FROM outbox_outboxwork WHERE effect_key = $1",
      [`rollback:${customerId}`],
    );
    expect(rollbackWork.rows[0].count).toBe(0);
  } finally {
    await client.query(
      "DELETE FROM outbox_outboxwork WHERE effect_key LIKE '%830501%'",
    );
    await client.end();
    await fetch(`${state.telegramApiBaseUrl}/__control/clock`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ now: null }),
    });
  }
}, 30_000);
