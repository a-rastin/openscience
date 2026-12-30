import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Simultaneous changed-input requests under one retry key return one success and one 409 without a second write", async () => {
  const state = readHarnessState();
  const customerId = "830209";
  const referenceA = "opaque-order-830209-a";
  const referenceB = "opaque-order-830209-b";
  const retryKey = "retry-830209-edit";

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

  await sendUpdate({ kind: "message", text: "/start" });

  const connection = {
    host: state.database.host,
    port: state.database.port,
    database: state.database.name,
    user: state.database.user,
    password: state.database.password,
  };
  const client = new pg.Client(connection);
  const lockClient = new pg.Client(connection);
  await client.connect();
  await lockClient.connect();
  try {
    const customer = await client.query(
      "SELECT id FROM access_customer WHERE telegram_id = $1",
      [customerId],
    );
    expect(customer.rows).toHaveLength(1);
    for (const reference of [referenceA, referenceB]) {
      await client.query(
        "INSERT INTO orders_order (customer_id, reference, title, researcher_name, state, offering, version) VALUES ($1, $2, $3, $4, $5, $6, $7)",
        [customer.rows[0].id, reference, `عنوان ${reference}`, "", "awaiting_review", "thesis_proposal", 1],
      );
    }

    await lockClient.query("BEGIN");
    await lockClient.query("LOCK TABLE access_mutationretry IN SHARE MODE");

    const requests = Promise.all(
      [referenceA, referenceB].map((reference) =>
        sendUpdate({
          kind: "callback",
          text: `edit_title:${reference}:1`,
          title: `عنوان ویرایش‌شده ${reference}`,
        }),
      ),
    );

    const deadline = Date.now() + 10_000;
    let waiting = 0;
    while (Date.now() < deadline) {
      const locks = await client.query(
        `SELECT count(*)::int AS waiting
         FROM pg_locks l
         JOIN pg_class c ON l.relation = c.oid
         WHERE c.relname = 'access_mutationretry' AND NOT l.granted`,
      );
      waiting = locks.rows[0].waiting;
      if (waiting >= 2) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(waiting).toBeGreaterThanOrEqual(2);

    await lockClient.query("ROLLBACK");
    const results = await requests;
    const statuses = results.map((result) => result.status).sort((a, b) => a - b);
    expect(statuses).toEqual([200, 409]);
    const conflict = results.find((result) => result.status === 409);
    expect(conflict?.body).toEqual({
      reason: "retry_key_conflict",
      action: "use_new_retry_key",
    });

    const stored = await client.query(
      "SELECT reference, version FROM orders_order WHERE reference = ANY($1) ORDER BY reference",
      [[referenceA, referenceB]],
    );
    expect(stored.rows.map((row) => row.version).sort()).toEqual([1, 2]);

    const retries = await client.query(
      "SELECT retry_key FROM access_mutationretry WHERE retry_key = $1",
      [retryKey],
    );
    expect(retries.rows).toHaveLength(1);
  } finally {
    await lockClient.end().catch(() => {});
    await client.end();
  }
});
