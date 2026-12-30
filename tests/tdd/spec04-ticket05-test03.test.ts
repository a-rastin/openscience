import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Unavailable, wrong-purpose, foreign Customer and foreign Order source references are rejected before an eligible retry succeeds", async () => {
  const state = readHarnessState();
  const senderId = "940503";
  const displayName = "مشتری 940503";

  const control = async (method: string, body?: unknown) => {
    const response = await fetch(`${state.telegramApiBaseUrl}/__control`, {
      method,
      headers:
        body === undefined ? undefined : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    expect(response.status).toBe(200);
    return response.json();
  };

  const sendUpdate = async (
    body: Record<string, unknown>,
    retryKey: string,
  ) => {
    const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${state.botApiToken}`,
        "Content-Type": "application/json",
        "X-Telegram-Sender-Id": senderId,
        "Idempotency-Key": retryKey,
      },
      body: JSON.stringify({
        display_name: displayName,
        chat_type: "private",
        kind: "callback",
        ...body,
      }),
    });
    return { status: response.status, body: await response.json() };
  };

  const client = new pg.Client({
    host: state.database.host,
    port: state.database.port,
    database: state.database.name,
    user: state.database.user,
    password: state.database.password,
  });
  await client.connect();

  try {
    await control("PUT", {
      memberships: { [senderId]: { status: "member" } },
    });
    await sendUpdate({ kind: "message", text: "/start" }, "start-940503");
    const started = await sendUpdate(
      { text: "intake:start:paper" },
      "start-paper-940503",
    );
    expect(started.status).toBe(200);
    const reference = started.body.draft.reference as string;
    const owner = await client.query(
      `SELECT d.order_id::int AS order_id, d.customer_id::int AS customer_id
       FROM orders_intakedraft d WHERE d.reference = $1`,
      [reference],
    );
    const orderId = owner.rows[0].order_id as number;
    const customerId = owner.rows[0].customer_id as number;

    const otherOrder = await client.query(
      `INSERT INTO orders_order
         (customer_id, reference, title, researcher_name, state, offering, intake_completed, version)
       VALUES ($1, $2, '', '', 'intake', 'paper', false, 1)
       RETURNING id::int AS id`,
      [customerId, `other-order-${reference}`],
    );
    const otherCustomer = await client.query(
      `INSERT INTO access_customer (telegram_id, display_name, created_at, wallet_version)
       VALUES ($1, 'دیگر', now(), 0)
       RETURNING id::int AS id`,
      ["940599"],
    );
    const foreignOrder = await client.query(
      `INSERT INTO orders_order
         (customer_id, reference, title, researcher_name, state, offering, intake_completed, version)
       VALUES ($1, $2, '', '', 'intake', 'paper', false, 1)
       RETURNING id::int AS id`,
      [otherCustomer.rows[0].id, `foreign-order-${reference}`],
    );

    const prepare = async (
      ref: string,
      order: number,
      purpose: string,
      available: boolean,
    ) => {
      await client.query(
        `INSERT INTO orders_filereference (order_id, reference, purpose, available)
         VALUES ($1, $2, $3, $4)`,
        [order, ref, purpose, available],
      );
    };

    await prepare(`source-unavailable-${reference}`, orderId, "source", false);
    await prepare(`source-wrong-purpose-${reference}`, orderId, "proposal", true);
    await prepare(
      `source-other-order-${reference}`,
      otherOrder.rows[0].id,
      "source",
      true,
    );
    await prepare(
      `source-foreign-${reference}`,
      foreignOrder.rows[0].id,
      "source",
      true,
    );

    const chosen = await sendUpdate(
      { text: `intake:answer:${reference}:source_type:1:thesis` },
      "paper-choose-thesis-940503",
    );
    expect(chosen.status).toBe(200);

    const rejected = [
      `source-missing-${reference}`,
      `source-unavailable-${reference}`,
      `source-wrong-purpose-${reference}`,
      `source-other-order-${reference}`,
      `source-foreign-${reference}`,
    ];
    for (const [index, fileReference] of rejected.entries()) {
      const response = await sendUpdate(
        {
          text: `intake:answer:${reference}:source:2`,
          file_reference: fileReference,
        },
        `reject-source-940503-${index}`,
      );
      expect(response.status).toBe(400);
      expect(response.body).toMatchObject({
        reason: "invalid_answer",
        action: "resume_intake",
        draft: {
          reference,
          offering: "paper",
          step: "source",
          version: 2,
          answers: { source_type: "thesis" },
        },
        question: {
          step: "source",
          kind: "file",
          prompt: "فایل پایان‌نامه خود را بارگذاری کنید",
        },
      });
      expect(JSON.stringify(response.body)).not.toContain(fileReference);
    }

    const unchanged = await client.query(
      `SELECT d.current_step, d.version,
              (SELECT count(*)::int FROM orders_intakeanswer a
               WHERE a.draft_id = d.id) AS answers
       FROM orders_intakedraft d WHERE d.reference = $1`,
      [reference],
    );
    expect(unchanged.rows).toEqual([
      { current_step: "source", version: 2, answers: 1 },
    ]);

    await prepare(`source-eligible-${reference}`, orderId, "source", true);
    const accepted = await sendUpdate(
      {
        text: `intake:answer:${reference}:source:2`,
        file_reference: `source-eligible-${reference}`,
      },
      "accept-source-940503",
    );
    expect(accepted.status).toBe(200);
    expect(accepted.body).toMatchObject({
      view: "intake",
      draft: {
        reference,
        offering: "paper",
        step: "instructions",
        version: 3,
        answers: {
          source_type: "thesis",
          source: `source-eligible-${reference}`,
        },
      },
    });
    const instructionsSkipped = await sendUpdate(
      { text: `intake:answer:${reference}:instructions:3` },
      "instructions-source-940503",
    );
    expect(instructionsSkipped.status).toBe(200);
    const completed = await sendUpdate(
      { text: `intake:answer:${reference}:discount_code:4` },
      "discount-source-940503",
    );
    expect(completed.status).toBe(200);
    expect(completed.body).toMatchObject({
      view: "intake_completed",
      draft: {
        reference,
        offering: "paper",
        step: "completed",
        version: 5,
        answers: {
          source_type: "thesis",
          source: `source-eligible-${reference}`,
        },
      },
    });

    const stored = await client.query(
      `SELECT a.field, a.value
       FROM orders_intakeanswer a
       JOIN orders_intakedraft d ON d.id = a.draft_id
       WHERE d.reference = $1
       ORDER BY a.field`,
      [reference],
    );
    expect(stored.rows).toEqual([
      { field: "discount_code", value: "" },
      { field: "instructions", value: "" },
      { field: "source", value: `source-eligible-${reference}` },
      { field: "source_type", value: "thesis" },
    ]);
  } finally {
    await client.end();
  }
});
