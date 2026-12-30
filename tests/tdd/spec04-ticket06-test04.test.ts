import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Thesis findings no asks about data, requires a data file and rejects ineligible references before completing", async () => {
  const state = readHarnessState();
  const senderId = "940641";
  const otherSenderId = "940642";
  const displayName = "مشتری 940641";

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
      "start-940641",
    );
    await sendUpdate(
      otherSenderId,
      "مشتری 940642",
      { kind: "message", text: "/start" },
      "start-940642",
    );
    const started = await sendUpdate(
      senderId,
      displayName,
      { text: "intake:start:thesis" },
      "start-thesis-940641",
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
         VALUES ($1, $2, $3, $4, '/private/secret-940641')`,
        [fileOrderId, fileReference, purpose, available],
      );
    };
    const proposalReference = "private-proposal-940641";
    await prepare(proposalReference, orderId, "proposal", true);
    const majorText = "مطالعات میان‌رشته‌ای سلامت";

    for (const [step, version, value] of [
      ["university", 1, "دانشگاه شیراز"],
      ["degree", 2, "professional_doctorate"],
      ["major", 3, majorText],
    ] as const) {
      const answered = await sendUpdate(
        senderId,
        displayName,
        {
          text: `intake:answer:${reference}:${step}:${version}`,
          answer: value,
        },
        `answer-${step}-940641`,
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
      "proposal-940641",
    );
    expect(proposal.status).toBe(200);
    expect(proposal.body).toMatchObject({
      draft: { step: "findings", version: 5 },
    });

    const findingsNo = await sendUpdate(
      senderId,
      displayName,
      { text: `intake:answer:${reference}:findings:5:no` },
      "findings-no-940641",
    );
    expect(findingsNo.status).toBe(200);
    expect(findingsNo.body).toMatchObject({
      view: "intake",
      draft: {
        reference,
        offering: "thesis",
        step: "data",
        version: 6,
        answers: {
          degree: "professional_doctorate",
          findings: "no",
          major: majorText,
          proposal: proposalReference,
          university: "دانشگاه شیراز",
        },
      },
      question: {
        step: "data",
        kind: "choice",
        prompt: "آیا داده‌های مطالعه شما آماده می‌باشد؟",
        options: [
          { value: "yes", label: "بله" },
          { value: "no", label: "خیر" },
        ],
      },
    });
    expect(findingsNo.body.buttons).toContainEqual({
      text: "بله",
      action: `intake:answer:${reference}:data:6:yes`,
    });
    expect(findingsNo.body.buttons).toContainEqual({
      text: "خیر",
      action: `intake:answer:${reference}:data:6:no`,
    });

    const missingDataChoice = await sendUpdate(
      senderId,
      displayName,
      { text: `intake:answer:${reference}:data:6` },
      "missing-data-choice-940641",
    );
    expect(missingDataChoice.status).toBe(400);
    expect(missingDataChoice.body).toMatchObject({
      reason: "invalid_answer",
      draft: { step: "data", version: 6 },
      question: { step: "data" },
    });

    const dataYes = await sendUpdate(
      senderId,
      displayName,
      { text: `intake:answer:${reference}:data:6:yes` },
      "data-yes-940641",
    );
    expect(dataYes.status).toBe(200);
    expect(dataYes.body).toMatchObject({
      view: "intake",
      draft: {
        reference,
        offering: "thesis",
        step: "data_file",
        version: 7,
        answers: { findings: "no", data: "yes" },
      },
      question: {
        step: "data_file",
        kind: "file",
        prompt: "داده‌های مطالعه را ارسال کنید.",
      },
    });

    const otherOrder = await client.query(
      `INSERT INTO orders_order
         (customer_id, reference, title, researcher_name, offering, state, intake_completed, version)
       VALUES ($1, 'other-order-940641', '', '', 'thesis', 'intake', false, 1)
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
       VALUES ($1, 'foreign-order-940641', '', '', 'thesis', 'intake', false, 1)
       RETURNING id::int AS id`,
      [otherCustomer.rows[0].id],
    );

    const validData = "private-data-940641";
    await prepare(validData, orderId, "data_file", true);
    await prepare("data-unavailable-940641", orderId, "data_file", false);
    await prepare("data-wrong-purpose-940641", orderId, "findings_file", true);
    await prepare(
      "data-other-order-940641",
      otherOrder.rows[0].id,
      "data_file",
      true,
    );
    await prepare(
      "data-foreign-940641",
      foreignOrder.rows[0].id,
      "data_file",
      true,
    );

    const baselineAnswers = {
      data: "yes",
      degree: "professional_doctorate",
      findings: "no",
      major: majorText,
      proposal: proposalReference,
      university: "دانشگاه شیراز",
    };
    const rejected = [
      { text: `intake:answer:${reference}:data_file:7` },
      {
        text: `intake:answer:${reference}:data_file:7`,
        file_reference: "   ",
      },
      {
        text: `intake:answer:${reference}:data_file:7`,
        file_reference: "data-unavailable-940641",
      },
      {
        text: `intake:answer:${reference}:data_file:7`,
        file_reference: "data-wrong-purpose-940641",
      },
      {
        text: `intake:answer:${reference}:data_file:7`,
        file_reference: "data-other-order-940641",
      },
      {
        text: `intake:answer:${reference}:data_file:7`,
        file_reference: "data-foreign-940641",
      },
    ];
    for (const [index, item] of rejected.entries()) {
      const response = await sendUpdate(
        senderId,
        displayName,
        item,
        `reject-data-940641-${index}`,
      );
      expect(response.status).toBe(400);
      expect(response.body).toMatchObject({
        reason: "invalid_answer",
        action: "resume_intake",
        draft: {
          reference,
          offering: "thesis",
          step: "data_file",
          version: 7,
          answers: baselineAnswers,
        },
        question: {
          step: "data_file",
          kind: "file",
          prompt: "داده‌های مطالعه را ارسال کنید.",
        },
      });
    }

    const stored = await client.query(
      `SELECT d.current_step, d.version,
              (SELECT count(*)::int FROM orders_intakeanswer a
               WHERE a.draft_id = d.id) AS answers
       FROM orders_intakedraft d WHERE d.reference = $1`,
      [reference],
    );
    expect(stored.rows).toEqual([
      { current_step: "data_file", version: 7, answers: 6 },
    ]);

    await control(
      `${state.telegramApiBaseUrl}/__control/restart-server`,
      "POST",
    );
    await control(`${state.telegramApiBaseUrl}/__control/queue`, "PUT", {
      clear: true,
    });

    const resumed = await sendUpdate(
      senderId,
      displayName,
      { text: `intake:resume:${reference}` },
      "resume-data-940641",
    );
    expect(resumed.status).toBe(200);
    expect(resumed.body).toMatchObject({
      view: "intake",
      draft: {
        reference,
        step: "data_file",
        version: 7,
        answers: baselineAnswers,
      },
      question: {
        step: "data_file",
        kind: "file",
        prompt: "داده‌های مطالعه را ارسال کنید.",
      },
    });

    const completed = await sendUpdate(
      senderId,
      displayName,
      {
        text: `intake:answer:${reference}:data_file:7`,
        file_reference: validData,
      },
      "accept-data-940641",
    );
    expect(completed.status).toBe(200);
    expect(completed.body).toMatchObject({
      view: "intake_completed",
      message: expect.stringContaining("فرم سفارش تکمیل شد."),
      draft: {
        reference,
        offering: "thesis",
        step: "completed",
        version: 8,
        answers: {
          ...baselineAnswers,
          data_file: validData,
        },
      },
    });
    expect(completed.body.question).toBeUndefined();
    const serialized = JSON.stringify(completed.body);
    for (const forbidden of [
      "سنتتیک",
      "توضیحات اضافه",
      "کد تخفیف",
    ]) {
      expect(serialized).not.toContain(forbidden);
    }
    const completion = await client.query(
      `SELECT d.status, o.intake_completed,
              (SELECT count(*)::int FROM orders_intakeanswer a
               WHERE a.draft_id = d.id) AS answers
       FROM orders_intakedraft d
       JOIN orders_order o ON o.id = d.order_id
       WHERE d.reference = $1`,
      [reference],
    );
    expect(completion.rows).toEqual([
      { status: "completed", intake_completed: true, answers: 7 },
    ]);
  } finally {
    await client.end();
  }
});
