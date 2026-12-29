import pg from "pg";
import { expect, test } from "vitest";
import { runOutbox } from "../harness/outbox";
import { readHarnessState } from "../harness/state";

test("Two dispatchers lease one due row while future, completed and leased rows stay out and only the row ID is queued", async () => {
  const state = readHarnessState();
  const customerId = "830504";
  const reference = "opaque-order-830504";
  const fixedNow = "2026-12-30T12:00:00Z";

  const control = await fetch(`${state.telegramApiBaseUrl}/__control`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({}),
  });
  expect(control.status).toBe(200);
  await fetch(`${state.telegramApiBaseUrl}/__control/clock`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ now: fixedNow }),
  });

  const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${state.botApiToken}`,
      "Content-Type": "application/json",
      "X-Telegram-Sender-Id": customerId,
      "Idempotency-Key": "start-830504",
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
      [customer.rows[0].id, reference, "عنوان اولیه 830504", "", "awaiting_review", "thesis_proposal", 1],
    );
    const payload = JSON.stringify({
      document_bytes: "PRIVATE-DOC-BYTES-830504",
      payment_payload: { secret: "PAYMENT-SECRET-830504" },
    });
    const createWork = async (workType: string, target: number) => {
      const result = await runOutbox([
        "example",
        "--work-type",
        workType,
        "--effect-key",
        `dispatch:${workType}:${customerId}`,
        "--target-version",
        String(target),
        "--order-reference",
        reference,
        "--new-title",
        `عنوان ${workType}`,
        "--payload",
        payload,
      ]);
      expect(result.code, result.stderr).toBe(0);
      return JSON.parse(result.stdout).work_id as number;
    };

    const dueId = await createWork("notification", 2);
    const futureId = await createWork("document_mirror", 3);
    const completedId = await createWork("file_release", 4);
    const leasedId = await createWork("refund", 5);

    await client.query(
      "UPDATE outbox_outboxwork SET next_retry_at = $1 WHERE id = $2",
      ["2026-12-30T13:00:00Z", futureId],
    );
    await client.query(
      "UPDATE outbox_outboxwork SET completed_at = $1 WHERE id = $2",
      [fixedNow, completedId],
    );
    await client.query(
      "UPDATE outbox_outboxwork SET lease_expires_at = $1 WHERE id = $2",
      ["2026-12-30T12:10:00Z", leasedId],
    );
    await client.query(
      "UPDATE outbox_outboxwork SET completed_at = $1 WHERE completed_at IS NULL AND effect_key NOT LIKE '%830504%'",
      [fixedNow],
    );

    const queueUrl = `${state.telegramApiBaseUrl}/__valkey/enqueue`;
    const dispatch = () =>
      runOutbox([
        "dispatch",
        "--queue-url",
        queueUrl,
        "--lease-seconds",
        "60",
      ]);
    const [first, second] = await Promise.all([dispatch(), dispatch()]);
    expect(first.code, first.stderr).toBe(0);
    expect(second.code, second.stderr).toBe(0);

    const controlState = await (
      await fetch(`${state.telegramApiBaseUrl}/__control`)
    ).json();
    expect(controlState.queue).toEqual([{ work_id: dueId }]);
    expect(JSON.stringify(controlState.queue)).not.toContain(
      "PRIVATE-DOC-BYTES-830504",
    );
    expect(JSON.stringify(controlState.queue)).not.toContain(
      "PAYMENT-SECRET-830504",
    );

    const rows = await client.query(
      `SELECT id::int AS id, completed_at, lease_expires_at
       FROM outbox_outboxwork
       WHERE id = ANY($1::bigint[])`,
      [[dueId, futureId, completedId, leasedId]],
    );
    const byId = Object.fromEntries(rows.rows.map((row) => [row.id, row]));
    expect(byId[dueId].completed_at).toBeNull();
    expect(new Date(byId[dueId].lease_expires_at).toISOString()).toBe(
      "2026-12-30T12:01:00.000Z",
    );
    expect(byId[futureId].lease_expires_at).toBeNull();
    expect(byId[completedId].lease_expires_at).toBeNull();
    expect(new Date(byId[completedId].completed_at).toISOString()).toBe(
      new Date(fixedNow).toISOString(),
    );
    expect(new Date(byId[leasedId].lease_expires_at).toISOString()).toBe(
      "2026-12-30T12:10:00.000Z",
    );
  } finally {
    await client.query(
      "DELETE FROM outbox_outboxwork WHERE effect_key LIKE '%830504%'",
    );
    await client.end();
    await fetch(`${state.telegramApiBaseUrl}/__control/clock`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ now: null }),
    });
  }
}, 30_000);
