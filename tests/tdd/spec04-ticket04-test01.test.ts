import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Proposal editing requires an available proposal reference for its own Order before asking for comments", async () => {
  const state = readHarnessState();
  const senderId = "940411";
  const displayName = "مشتری 940411";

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
    await sendUpdate({ kind: "message", text: "/start" }, "start-940411");

    const started = await sendUpdate(
      { text: "intake:start:proposal_editing" },
      "start-proposal-editing-940411",
    );
    expect(started.status).toBe(200);
    expect(started.body).toMatchObject({
      view: "intake",
      draft: {
        offering: "proposal_editing",
        step: "proposal",
        version: 1,
        answers: {},
      },
      question: {
        step: "proposal",
        kind: "file",
        prompt: "فایل پروپوزال خود را بارگذاری کنید",
      },
    });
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
       VALUES ($1, $2, '', '', 'intake', 'proposal_editing', false, 1)
       RETURNING id::int AS id`,
      [customerId, `other-order-${reference}`],
    );
    const otherCustomer = await client.query(
      `INSERT INTO access_customer (telegram_id, display_name, created_at, wallet_version)
       VALUES ($1, 'دیگر', now(), 0)
       RETURNING id::int AS id`,
      ["940412"],
    );
    const foreignOrder = await client.query(
      `INSERT INTO orders_order
         (customer_id, reference, title, researcher_name, state, offering, intake_completed, version)
       VALUES ($1, $2, '', '', 'intake', 'proposal_editing', false, 1)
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

    await prepare(`proposal-valid-${reference}`, orderId, "proposal", true);
    await prepare(
      `proposal-unavailable-${reference}`,
      orderId,
      "proposal",
      false,
    );
    await prepare(`proposal-wrong-${reference}`, orderId, "comments", true);
    await prepare(
      `proposal-other-order-${reference}`,
      otherOrder.rows[0].id,
      "proposal",
      true,
    );
    await prepare(
      `proposal-foreign-${reference}`,
      foreignOrder.rows[0].id,
      "proposal",
      true,
    );

    const rejected = [
      "proposal-missing",
      `proposal-unavailable-${reference}`,
      `proposal-wrong-${reference}`,
      `proposal-other-order-${reference}`,
      `proposal-foreign-${reference}`,
    ];
    for (const [index, fileReference] of rejected.entries()) {
      const response = await sendUpdate(
        {
          text: `intake:answer:${reference}:proposal:1`,
          file_reference: fileReference,
        },
        `reject-proposal-940411-${index}`,
      );
      expect(response.status).toBe(400);
      expect(response.body).toMatchObject({
        reason: "invalid_answer",
        action: "resume_intake",
        draft: {
          reference,
          offering: "proposal_editing",
          step: "proposal",
          version: 1,
          answers: {},
        },
        question: {
          step: "proposal",
          kind: "file",
          prompt: "فایل پروپوزال خود را بارگذاری کنید",
        },
      });
    }

    const unchanged = await client.query(
      `SELECT d.current_step, d.version,
              (SELECT count(*)::int FROM orders_intakeanswer a
               WHERE a.draft_id = d.id) AS answers
       FROM orders_intakedraft d WHERE d.reference = $1`,
      [reference],
    );
    expect(unchanged.rows).toEqual([
      { current_step: "proposal", version: 1, answers: 0 },
    ]);

    const accepted = await sendUpdate(
      {
        text: `intake:answer:${reference}:proposal:1`,
        file_reference: `proposal-valid-${reference}`,
      },
      "accept-proposal-940411",
    );
    expect(accepted.status).toBe(200);
    expect(accepted.body).toMatchObject({
      view: "intake",
      draft: {
        reference,
        offering: "proposal_editing",
        step: "comments",
        version: 2,
        answers: { proposal: `proposal-valid-${reference}` },
      },
      question: {
        step: "comments",
        kind: "comments",
        prompt: "اصلاحات مدنظر خود را بنویسید یا در قالب فایل بارگذاری نمایید.",
      },
    });
  } finally {
    await client.end();
  }
});
