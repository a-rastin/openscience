import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Resume after proposal upload rejects invalid comments references while keeping the original and completes with distinct references", async () => {
  const state = readHarnessState();
  const senderId = "940441";
  const displayName = "مشتری 940441";

  const control = async (
    url: string,
    method: string,
    body?: unknown,
  ) => {
    const response = await fetch(url, {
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
    await control(`${state.telegramApiBaseUrl}/__control`, "PUT", {
      memberships: { [senderId]: { status: "member" } },
    });
    await sendUpdate(
      { kind: "message", text: "/start" },
      "start-940441",
    );
    const started = await sendUpdate(
      { text: "intake:start:proposal_editing" },
      "start-proposal-editing-940441",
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
       VALUES ($1, $2, '', '', 'intake', 'proposal_editing', false, 1)
       RETURNING id::int AS id`,
      [customerId, `other-order-${reference}`],
    );
    const otherCustomer = await client.query(
      `INSERT INTO access_customer (telegram_id, display_name, created_at, wallet_version)
       VALUES ($1, 'دیگر', now(), 0)
       RETURNING id::int AS id`,
      ["940442"],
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
    const proposalReference = `proposal-valid-${reference}`;
    const commentsReference = `comments-valid-${reference}`;
    await prepare(proposalReference, orderId, "proposal", true);
    await prepare(commentsReference, orderId, "comments", true);
    await prepare(
      `comments-unavailable-${reference}`,
      orderId,
      "comments",
      false,
    );
    await prepare(
      `comments-wrong-purpose-${reference}`,
      orderId,
      "proposal",
      true,
    );
    await prepare(
      `comments-other-order-${reference}`,
      otherOrder.rows[0].id,
      "comments",
      true,
    );
    await prepare(
      `comments-foreign-${reference}`,
      foreignOrder.rows[0].id,
      "comments",
      true,
    );

    const uploaded = await sendUpdate(
      {
        text: `intake:answer:${reference}:proposal:1`,
        file_reference: proposalReference,
      },
      "upload-proposal-940441",
    );
    expect(uploaded.status).toBe(200);
    expect(uploaded.body).toMatchObject({
      draft: {
        reference,
        offering: "proposal_editing",
        step: "comments",
        version: 2,
        answers: { proposal: proposalReference },
      },
    });

    await control(
      `${state.telegramApiBaseUrl}/__control/restart-server`,
      "POST",
    );
    await control(`${state.telegramApiBaseUrl}/__control/queue`, "PUT", {
      clear: true,
    });

    const resumed = await sendUpdate(
      { text: `intake:resume:${reference}` },
      "resume-editing-940441",
    );
    expect(resumed.status).toBe(200);
    expect(resumed.body).toMatchObject({
      view: "intake",
      draft: {
        reference,
        offering: "proposal_editing",
        step: "comments",
        version: 2,
        answers: { proposal: proposalReference },
      },
      question: {
        step: "comments",
        kind: "comments",
        prompt: "اصلاحات مدنظر خود را بنویسید یا در قالب فایل بارگذاری نمایید.",
      },
    });

    const rejected = [
      "comments-missing",
      `comments-unavailable-${reference}`,
      `comments-wrong-purpose-${reference}`,
      `comments-other-order-${reference}`,
      `comments-foreign-${reference}`,
    ];
    for (const [index, fileReference] of rejected.entries()) {
      const response = await sendUpdate(
        {
          text: `intake:answer:${reference}:comments:2`,
          answer: "متن اصلاحات نباید حفظ شود",
          file_reference: fileReference,
        },
        `reject-comments-940441-${index}`,
      );
      expect(response.status).toBe(400);
      expect(response.body).toMatchObject({
        reason: "invalid_answer",
        action: "resume_intake",
        draft: {
          reference,
          offering: "proposal_editing",
          step: "comments",
          version: 2,
          answers: { proposal: proposalReference },
        },
        question: {
          step: "comments",
          kind: "comments",
          prompt: "اصلاحات مدنظر خود را بنویسید یا در قالب فایل بارگذاری نمایید.",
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
      { current_step: "comments", version: 2, answers: 1 },
    ]);

    const comments = await sendUpdate(
      {
        text: `intake:answer:${reference}:comments:2`,
        file_reference: commentsReference,
      },
      "complete-comments-940441",
    );
    expect(comments.status).toBe(200);
    expect(comments.body).toMatchObject({
      view: "intake",
      draft: {
        reference,
        offering: "proposal_editing",
        step: "instructions",
        version: 3,
        answers: {
          proposal: proposalReference,
          comments_file: commentsReference,
        },
      },
    });
    const instructionsSkipped = await sendUpdate(
      { text: `intake:answer:${reference}:instructions:3` },
      "instructions-940441",
    );
    expect(instructionsSkipped.status).toBe(200);
    const completed = await sendUpdate(
      { text: `intake:answer:${reference}:discount_code:4` },
      "discount-940441",
    );
    expect(completed.status).toBe(200);
    expect(completed.body).toMatchObject({
      view: "intake_completed",
      draft: {
        reference,
        offering: "proposal_editing",
        step: "completed",
        version: 5,
        answers: {
          proposal: proposalReference,
          comments_file: commentsReference,
        },
      },
    });

    const stored = await client.query(
      `SELECT a.field, a.value #>> '{}' AS value
       FROM orders_intakeanswer a
       JOIN orders_intakedraft d ON d.id = a.draft_id
       WHERE d.reference = $1
       ORDER BY a.field`,
      [reference],
    );
    expect(stored.rows).toEqual([
      { field: "comments_file", value: commentsReference },
      { field: "discount_code", value: "" },
      { field: "instructions", value: "" },
      { field: "proposal", value: proposalReference },
    ]);
  } finally {
    await client.end();
  }
}, 15000);
