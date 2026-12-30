import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Thesis findings yes requires a findings file, skips data and completes without consent or optional questions", async () => {
  const state = readHarnessState();
  const senderId = "940631";
  const otherSenderId = "940632";
  const displayName = "مشتری 940631";

  const control = async (url: string, method: string, body?: unknown) => {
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
    identity: string,
    name: string,
    body: Record<string, unknown>,
    retryKey: string,
  ) => {
    const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${state.botApiToken}`,
        "Content-Type": "application/json",
        "X-Telegram-Sender-Id": identity,
        "Idempotency-Key": retryKey,
      },
      body: JSON.stringify({
        display_name: name,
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
      memberships: {
        [senderId]: { status: "member" },
        [otherSenderId]: { status: "member" },
      },
    });
    await sendUpdate(
      senderId,
      displayName,
      { kind: "message", text: "/start" },
      "start-940631",
    );
    await sendUpdate(
      otherSenderId,
      "مشتری 940632",
      { kind: "message", text: "/start" },
      "start-940632",
    );
    const started = await sendUpdate(
      senderId,
      displayName,
      { text: "intake:start:thesis" },
      "start-thesis-940631",
    );
    expect(started.status).toBe(200);
    const reference = started.body.draft.reference as string;
    const order = await client.query(
      "SELECT id::int AS id, customer_id::int AS customer_id FROM orders_order WHERE reference = $1",
      [reference],
    );
    const orderId = order.rows[0].id;

    const prepare = async (
      fileReference: string,
      fileOrderId: number,
      purpose: string,
      available: boolean,
    ) => {
      await client.query(
        `INSERT INTO orders_filereference
           (order_id, reference, purpose, available, storage_path)
         VALUES ($1, $2, $3, $4, '/private/secret-940631')`,
        [fileOrderId, fileReference, purpose, available],
      );
    };
    const proposalReference = "private-proposal-940631";
    await prepare(proposalReference, orderId, "proposal", true);

    for (const [step, version, value] of [
      ["university", 1, "دانشگاه شهید بهشتی"],
      ["degree", 2, "phd"],
      ["major", 3, "بیوانفورماتیک کاربردی"],
    ] as const) {
      const answered = await sendUpdate(
        senderId,
        displayName,
        {
          text: `intake:answer:${reference}:${step}:${version}`,
          answer: value,
        },
        `answer-${step}-940631`,
      );
      expect(answered.status).toBe(200);
    }
    const proposal = await sendUpdate(
      senderId,
      displayName,
      {
        text: `intake:answer:${reference}:proposal:4`,
        file_reference: proposalReference,
      },
      "proposal-940631",
    );
    expect(proposal.status).toBe(200);
    expect(proposal.body).toMatchObject({
      draft: { step: "findings", version: 5 },
      question: {
        step: "findings",
        kind: "choice",
        prompt: "آیا فصل یافته‌های پایان‌نامه شما نوشته شده است؟",
      },
    });

    const missingChoice = await sendUpdate(
      senderId,
      displayName,
      { text: `intake:answer:${reference}:findings:5` },
      "missing-findings-choice-940631",
    );
    expect(missingChoice.status).toBe(400);
    expect(missingChoice.body).toMatchObject({
      reason: "invalid_answer",
      draft: { step: "findings", version: 5 },
      question: { step: "findings" },
    });

    const findingsYes = await sendUpdate(
      senderId,
      displayName,
      { text: `intake:answer:${reference}:findings:5:yes` },
      "findings-yes-940631",
    );
    expect(findingsYes.status).toBe(200);
    expect(findingsYes.body).toMatchObject({
      view: "intake",
      draft: {
        reference,
        offering: "thesis",
        step: "findings_file",
        version: 6,
        answers: { findings: "yes" },
      },
      question: {
        step: "findings_file",
        kind: "file",
        prompt: "فایل فصل یافته‌ها را ارسال کنید.",
      },
    });

    const otherOrder = await client.query(
      `INSERT INTO orders_order
         (customer_id, reference, title, researcher_name, offering, state, intake_completed, version)
       VALUES ($1, 'other-order-940631', '', '', 'thesis', 'intake', false, 1)
       RETURNING id::int AS id`,
      [order.rows[0].customer_id],
    );
    const otherCustomer = await client.query(
      "SELECT id::int AS id FROM access_customer WHERE telegram_id = $1",
      [otherSenderId],
    );
    const foreignOrder = await client.query(
      `INSERT INTO orders_order
         (customer_id, reference, title, researcher_name, offering, state, intake_completed, version)
       VALUES ($1, 'foreign-order-940631', '', '', 'thesis', 'intake', false, 1)
       RETURNING id::int AS id`,
      [otherCustomer.rows[0].id],
    );

    const validFindings = "private-findings-940631";
    await prepare(validFindings, orderId, "findings_file", true);
    await prepare("findings-unavailable-940631", orderId, "findings_file", false);
    await prepare("findings-wrong-940631", orderId, "proposal", true);
    await prepare(
      "findings-other-order-940631",
      otherOrder.rows[0].id,
      "findings_file",
      true,
    );
    await prepare(
      "findings-foreign-940631",
      foreignOrder.rows[0].id,
      "findings_file",
      true,
    );

    const rejected = [
      { text: `intake:answer:${reference}:findings_file:6` },
      {
        text: `intake:answer:${reference}:findings_file:6`,
        file_reference: "   ",
      },
      {
        text: `intake:answer:${reference}:findings_file:6`,
        file_reference: "findings-unavailable-940631",
      },
      {
        text: `intake:answer:${reference}:findings_file:6`,
        file_reference: "findings-wrong-940631",
      },
      {
        text: `intake:answer:${reference}:findings_file:6`,
        file_reference: "findings-other-order-940631",
      },
      {
        text: `intake:answer:${reference}:findings_file:6`,
        file_reference: "findings-foreign-940631",
      },
    ];
    for (const [index, item] of rejected.entries()) {
      const response = await sendUpdate(
        senderId,
        displayName,
        item,
        `reject-findings-940631-${index}`,
      );
      expect(response.status).toBe(400);
      expect(response.body).toMatchObject({
        reason: "invalid_answer",
        action: "resume_intake",
        draft: {
          reference,
          offering: "thesis",
          step: "findings_file",
          version: 6,
          answers: { findings: "yes" },
        },
        question: {
          step: "findings_file",
          kind: "file",
          prompt: "فایل فصل یافته‌ها را ارسال کنید.",
        },
      });
    }

    const beforeCompletion = await client.query(
      `SELECT d.current_step, d.version,
              (SELECT count(*)::int FROM orders_intakeanswer a
               WHERE a.draft_id = d.id AND a.field IN ('data', 'consent'))
                AS unexpected_answers,
              (SELECT count(*)::int FROM orders_intakeanswer a
               WHERE a.draft_id = d.id AND a.field = 'findings'
                 AND a.value #>> '{}' = 'no') AS negative_findings
       FROM orders_intakedraft d WHERE d.reference = $1`,
      [reference],
    );
    expect(beforeCompletion.rows).toEqual([
      {
        current_step: "findings_file",
        version: 6,
        unexpected_answers: 0,
        negative_findings: 0,
      },
    ]);

    const completed = await sendUpdate(
      senderId,
      displayName,
      {
        text: `intake:answer:${reference}:findings_file:6`,
        file_reference: validFindings,
      },
      "accept-findings-940631",
    );
    expect(completed.status).toBe(200);
    expect(completed.body).toMatchObject({
      view: "intake_completed",
      message: expect.stringContaining("فرم سفارش تکمیل شد."),
      draft: {
        reference,
        offering: "thesis",
        step: "completed",
        version: 7,
        answers: {
          findings: "yes",
          findings_file: validFindings,
          proposal: proposalReference,
        },
      },
    });
    expect(completed.body.question).toBeUndefined();
    const serialized = JSON.stringify(completed.body);
    for (const forbidden of [
      "سنتتیک",
      "توضیحات اضافه",
      "کد تخفیف",
      "داده‌های مطالعه",
    ]) {
      expect(serialized).not.toContain(forbidden);
    }
    const stored = await client.query(
      `SELECT d.status, o.intake_completed,
              (SELECT count(*)::int FROM orders_intakeanswer a
               WHERE a.draft_id = d.id) AS answers
       FROM orders_intakedraft d
       JOIN orders_order o ON o.id = d.order_id
       WHERE d.reference = $1`,
      [reference],
    );
    expect(stored.rows).toEqual([
      { status: "completed", intake_completed: true, answers: 6 },
    ]);
  } finally {
    await client.end();
  }
});
