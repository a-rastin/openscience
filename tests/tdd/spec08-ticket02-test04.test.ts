import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Racing two title edits from one version commits one change, returns the latest version to the loser and replays or rejects the winning key safely", async () => {
  const state = readHarnessState();
  const customerId = "980601";
  const reference = "title-race-980601";
  const initialTitle = "عنوان اولیه مسابقه 980601";
  const firstTitle = "عنوان همزمان الف 980601";
  const secondTitle = "عنوان همزمان ب 980601";
  const changedTitle = "عنوان تغییر یافته 980601";

  const sendUpdate = async (
    body: Record<string, unknown>,
    retryKey?: string,
  ) => {
    const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${state.botApiToken}`,
        "Content-Type": "application/json",
        "X-Telegram-Sender-Id": customerId,
        ...(retryKey ? { "Idempotency-Key": retryKey } : {}),
      },
      body: JSON.stringify({
        display_name: `مشتری ${customerId}`,
        chat_type: "private",
        ...body,
      }),
    });
    return { status: response.status, body: await response.json() };
  };

  await sendUpdate({ kind: "message", text: "/start" }, "start-980601");

  const connection = {
    ...state.database,
    database: state.database.name,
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
    const customerInternalId = customer.rows[0].id as number;
    const inserted = await client.query(
      `INSERT INTO orders_order
         (customer_id, reference, title, researcher_name, state, offering, version, intake_completed)
       VALUES ($1, $2, $3, '', 'awaiting_deposit', 'thesis_proposal', 4, TRUE) RETURNING id`,
      [customerInternalId, reference, initialTitle],
    );
    const orderId = inserted.rows[0].id as number;
    const draft = await client.query(
      `INSERT INTO orders_intakedraft
         (customer_id, order_id, reference, offering, current_step, status, created_at, updated_at)
       VALUES ($1, $2, $3, 'thesis_proposal', 'completed', 'completed', now(), now()) RETURNING id`,
      [customerInternalId, orderId, `draft-${reference}`],
    );
    const draftId = draft.rows[0].id as number;
    await client.query(
      "INSERT INTO orders_intakeanswer (draft_id, field, value) VALUES ($1, 'title', $2::jsonb)",
      [draftId, JSON.stringify(initialTitle)],
    );

    await lockClient.query("BEGIN");
    await lockClient.query(
      "SELECT id FROM orders_order WHERE reference = $1 FOR UPDATE",
      [reference],
    );

    const requests = [firstTitle, secondTitle].map((title, index) => ({
      body: {
        kind: "callback",
        text: `edit_title:${reference}:4`,
        title,
      },
      key: `race-980601-${index}`,
    }));
    const edits = Promise.all(
      requests.map((request) => sendUpdate(request.body, request.key)),
    );
    await new Promise((resolve) => setTimeout(resolve, 300));
    await lockClient.query("ROLLBACK");
    const results = await edits;
    expect(results.map((result) => result.status).sort((a, b) => a - b)).toEqual([
      200, 409,
    ]);

    const winnerIndex = results.findIndex((result) => result.status === 200);
    const winner = results[winnerIndex];
    const loser = results.find((result) => result.status === 409)!;
    const winningTitle = winner.body.order.title as string;
    expect([firstTitle, secondTitle]).toContain(winningTitle);
    expect(winner.body.order).toMatchObject({
      reference,
      title: winningTitle,
      version: 5,
    });
    expect(loser.body).toEqual({
      reason: "order_version_conflict",
      action: "open_order_detail",
      order: { reference, title: winningTitle, version: 5 },
    });

    const stored = async () => {
      const order = await client.query(
        "SELECT title, version FROM orders_order WHERE id = $1",
        [orderId],
      );
      const answer = await client.query(
        "SELECT value #>> '{}' AS title FROM orders_intakeanswer WHERE draft_id = $1 AND field = 'title'",
        [draftId],
      );
      return {
        order: order.rows[0],
        answer: answer.rows[0]?.title,
      };
    };
    expect(await stored()).toEqual({
      order: { title: winningTitle, version: 5 },
      answer: winningTitle,
    });

    const winningRequest = requests[winnerIndex];
    const replay = await sendUpdate(winningRequest.body, winningRequest.key);
    expect(replay.status).toBe(200);
    expect(replay.body).toEqual(winner.body);
    expect(await stored()).toEqual({
      order: { title: winningTitle, version: 5 },
      answer: winningTitle,
    });

    const changed = await sendUpdate(
      {
        kind: "callback",
        text: `edit_title:${reference}:4`,
        title: changedTitle,
      },
      winningRequest.key,
    );
    expect(changed.status).toBe(409);
    expect(changed.body).toEqual({
      reason: "retry_key_conflict",
      action: "use_new_retry_key",
    });
    expect(await stored()).toEqual({
      order: { title: winningTitle, version: 5 },
      answer: winningTitle,
    });
    const retries = await client.query(
      "SELECT count(*)::int AS count FROM access_mutationretry WHERE retry_key = $1",
      [winningRequest.key],
    );
    expect(retries.rows).toEqual([{ count: 1 }]);
  } finally {
    await lockClient.end().catch(() => {});
    await client.end();
  }
}, 30_000);
