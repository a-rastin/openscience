import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test.each([
  { transition: "on the final answer", senderId: "940907", resumeCompleted: false },
  { transition: "on resume after false completion", senderId: "940908", resumeCompleted: true },
])("Intake returns to the missing private document $transition", async ({ senderId, resumeCompleted }) => {
  const state = readHarnessState();
  const membership = await fetch(`${state.telegramApiBaseUrl}/__control`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ memberships: { [senderId]: { status: "member" } } }),
  });
  expect(membership.status).toBe(200);

  async function send(text: string, retryKey: string, fileReference?: string) {
    const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${state.botApiToken}`,
        "Content-Type": "application/json",
        "X-Telegram-Sender-Id": senderId,
        "Idempotency-Key": retryKey,
      },
      body: JSON.stringify({
        kind: text === "/start" ? "message" : "callback",
        chat_type: "private",
        display_name: "مشتری",
        text,
        file_reference: fileReference,
      }),
    });
    expect(response.status).toBe(200);
    return response.json();
  }

  const client = new pg.Client({
    host: state.database.host,
    port: state.database.port,
    database: state.database.name,
    user: state.database.user,
    password: state.database.password,
  });
  await client.connect();
  try {
    await send("/start", "start");
    const started = await send("intake:start:paper", "start-paper");
    const reference = started.draft.reference;
    const original = `paper-original-${senderId}`;
    const replacement = `paper-replacement-${senderId}`;
    await client.query(
      `INSERT INTO orders_filereference (order_id, reference, purpose)
       SELECT id, document, 'source' FROM orders_order
       CROSS JOIN unnest($2::text[]) AS document WHERE reference = $1`,
      [reference, [original, replacement]],
    );

    const answer = `intake:answer:${reference}`;
    await send(`${answer}:source_type:1:thesis`, "source-type");
    await send(`${answer}:source:2`, "original-source", original);
    await send(`${answer}:instructions:3`, "skip-instructions");
    await client.query(
      "UPDATE orders_filereference SET available = false WHERE reference = $1",
      [original],
    );

    if (resumeCompleted) {
      await client.query(
        `UPDATE orders_intakedraft SET status = 'completed', current_step = 'completed', version = 5
         WHERE reference = $1`,
        [reference],
      );
      await client.query(
        "UPDATE orders_order SET intake_completed = true WHERE reference = $1",
        [reference],
      );
      await client.query(
        `INSERT INTO orders_intakeanswer (draft_id, field, value)
         SELECT id, 'discount_code', to_jsonb(''::text)
         FROM orders_intakedraft WHERE reference = $1`,
        [reference],
      );
    }
    const blocked = resumeCompleted
      ? await send(`intake:resume:${reference}`, "resume-completed")
      : await send(`${answer}:discount_code:4`, "skip-discount");
    const version = resumeCompleted ? 6 : 5;
    expect(blocked).toMatchObject({
      view: "intake",
      draft: { reference, step: "source", version, answers: { source_type: "thesis" } },
      question: { step: "source", kind: "file" },
    });
    expect(blocked.price_offer).toBeUndefined();
    expect(blocked.message).not.toContain("فرم سفارش تکمیل شد.");
    const stored = await client.query(
      `SELECT d.status, o.intake_completed, o.state,
              EXISTS (SELECT FROM quotes_priceoffer p WHERE p.order_id = o.id) AS has_offer
       FROM orders_intakedraft d JOIN orders_order o ON d.order_id = o.id
       WHERE d.reference = $1`,
      [reference],
    );
    expect(stored.rows).toEqual([
      { status: "active", intake_completed: false, state: "intake", has_offer: false },
    ]);

    const resumed = await send(`intake:resume:${reference}`, "resume");
    expect(resumed).toEqual(blocked);
    const completed = await send(`${answer}:source:${version}`, "replacement-source", replacement);
    expect(completed).toMatchObject({
      view: "intake_completed",
      draft: { answers: { source: replacement, source_type: "thesis" } },
      price_offer: { order_reference: reference },
    });
  } finally {
    await client.end();
  }
}, 15000);
