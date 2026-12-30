import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Concurrent starts keep one active draft, block another offering and resume the same form", async () => {
  const state = readHarnessState();
  const senderId = "940401";
  const displayName = "مشتری 940401";
  const persian = /[\u0600-\u06FF]/;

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
    expect(
      (await sendUpdate({ kind: "message", text: "/start" }, "start-940401"))
        .status,
    ).toBe(200);

    const [first, second] = await Promise.all([
      sendUpdate(
        { text: "intake:start:thesis_proposal" },
        "start-thesis-940401-a",
      ),
      sendUpdate(
        { text: "intake:start:thesis_proposal" },
        "start-thesis-940401-b",
      ),
    ]);
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(first.body).toMatchObject({
      view: "intake",
      draft: {
        offering: "thesis_proposal",
        step: "university",
        version: 1,
        answers: {},
      },
      question: {
        step: "university",
        kind: "text",
        prompt: "نام دانشگاه محل تحصیل خود را وارد کنید",
      },
    });
    expect(first.body.message).toMatch(persian);
    expect(first.body.message).toContain(
      "نام دانشگاه محل تحصیل خود را وارد کنید",
    );
    const draftReference = first.body.draft.reference as string;
    expect(draftReference).toEqual(expect.any(String));
    expect(second.body.draft.reference).toBe(draftReference);

    const active = await client.query(
      `SELECT d.reference, d.offering, d.current_step, d.version,
              o.state AS order_state, o.offering AS order_offering
       FROM orders_intakedraft d
       JOIN orders_order o ON o.id = d.order_id
       JOIN access_customer c ON c.id = d.customer_id
       WHERE d.status = 'active' AND c.telegram_id = $1`,
      [senderId],
    );
    expect(active.rows).toEqual([
      {
        reference: draftReference,
        offering: "thesis_proposal",
        current_step: "university",
        version: 1,
        order_state: "intake",
        order_offering: "thesis_proposal",
      },
    ]);

    const blocked = await sendUpdate(
      { text: "intake:start:research_proposal" },
      "start-research-940401",
    );
    expect(blocked.status).toBe(409);
    expect(blocked.body).toMatchObject({
      reason: "intake_in_progress",
      action: "resume_active_intake",
      draft: {
        reference: draftReference,
        offering: "thesis_proposal",
        step: "university",
        version: 1,
      },
    });

    const resumed = await sendUpdate(
      { text: "intake:start:thesis_proposal" },
      "start-thesis-940401-c",
    );
    expect(resumed.status).toBe(200);
    expect(resumed.body.draft.reference).toBe(draftReference);
    expect(resumed.body.question).toMatchObject({
      step: "university",
      prompt: "نام دانشگاه محل تحصیل خود را وارد کنید",
    });

    const counts = await client.query(
      `SELECT
         (SELECT count(*)::int FROM orders_intakedraft d
          JOIN access_customer c ON c.id = d.customer_id
          WHERE c.telegram_id = $1) AS drafts,
         (SELECT count(*)::int FROM orders_order o
          JOIN access_customer c ON c.id = o.customer_id
          WHERE c.telegram_id = $1) AS orders,
         (SELECT count(*)::int FROM orders_intakedraft d
          JOIN access_customer c ON c.id = d.customer_id
          WHERE c.telegram_id = $1 AND d.status = 'active') AS active`,
      [senderId],
    );
    expect(counts.rows).toEqual([{ drafts: 1, orders: 1, active: 1 }]);
  } finally {
    await client.end();
  }
});
