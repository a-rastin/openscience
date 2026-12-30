import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Thesis proposal upload rejects missing, unavailable, wrong-purpose and foreign references then resumes at proposal", async () => {
  const state = readHarnessState();
  const senderId = "940621";
  const otherSenderId = "940622";
  const displayName = "مشتری 940621";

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
      "start-940621",
    );
    await sendUpdate(
      otherSenderId,
      "مشتری 940622",
      { kind: "message", text: "/start" },
      "start-940622",
    );

    const started = await sendUpdate(
      senderId,
      displayName,
      { text: "intake:start:thesis" },
      "start-thesis-940621",
    );
    expect(started.status).toBe(200);
    const reference = started.body.draft.reference as string;

    for (const [step, version, value] of [
      ["university", 1, "دانشگاه تهران"],
      ["degree", 2, "masters"],
      ["major", 3, "پژوهشگری بالینی"],
    ] as const) {
      const answered = await sendUpdate(
        senderId,
        displayName,
        {
          text: `intake:answer:${reference}:${step}:${version}`,
          answer: value,
        },
        `answer-${step}-940621`,
      );
      expect(answered.status).toBe(200);
    }

    const order = await client.query(
      "SELECT id::int AS id, customer_id::int AS customer_id FROM orders_order WHERE reference = $1",
      [reference],
    );
    expect(order.rows).toHaveLength(1);
    const orderId = order.rows[0].id;
    const otherOrder = await client.query(
      `INSERT INTO orders_order
         (customer_id, reference, title, researcher_name, offering, state, intake_completed, version)
       VALUES ($1, $2, '', '', 'thesis', 'intake', false, 1)
       RETURNING id::int AS id`,
      [orderId ? order.rows[0].customer_id : 0, `other-order-940621`],
    );
    const otherCustomer = await client.query(
      "SELECT id::int AS id FROM access_customer WHERE telegram_id = $1",
      [otherSenderId],
    );
    const foreignOrder = await client.query(
      `INSERT INTO orders_order
         (customer_id, reference, title, researcher_name, offering, state, intake_completed, version)
       VALUES ($1, $2, '', '', 'thesis', 'intake', false, 1)
       RETURNING id::int AS id`,
      [otherCustomer.rows[0].id, `foreign-order-940621`],
    );

    const prepare = async (
      fileReference: string,
      fileOrderId: number,
      purpose: string,
      available: boolean,
    ) => {
      await client.query(
        `INSERT INTO orders_filereference
           (order_id, reference, purpose, available, storage_path)
         VALUES ($1, $2, $3, $4, $5)`,
        [fileOrderId, fileReference, purpose, available, "/private/secret-940621"],
      );
    };
    const validReference = "private-proposal-940621";
    await prepare(validReference, orderId, "proposal", true);
    await prepare("proposal-unavailable-940621", orderId, "proposal", false);
    await prepare("proposal-wrong-purpose-940621", orderId, "findings", true);
    await prepare(
      "proposal-other-order-940621",
      otherOrder.rows[0].id,
      "proposal",
      true,
    );
    await prepare(
      "proposal-foreign-940621",
      foreignOrder.rows[0].id,
      "proposal",
      true,
    );

    const rejected = [
      { label: "missing", body: { text: `intake:answer:${reference}:proposal:4` } },
      {
        label: "blank",
        body: {
          text: `intake:answer:${reference}:proposal:4`,
          file_reference: "   ",
        },
      },
      {
        label: "unavailable",
        body: {
          text: `intake:answer:${reference}:proposal:4`,
          file_reference: "proposal-unavailable-940621",
        },
      },
      {
        label: "wrong-purpose",
        body: {
          text: `intake:answer:${reference}:proposal:4`,
          file_reference: "proposal-wrong-purpose-940621",
        },
      },
      {
        label: "other-order",
        body: {
          text: `intake:answer:${reference}:proposal:4`,
          file_reference: "proposal-other-order-940621",
        },
      },
      {
        label: "foreign",
        body: {
          text: `intake:answer:${reference}:proposal:4`,
          file_reference: "proposal-foreign-940621",
        },
      },
    ];
    const baselineAnswers = {
      degree: "masters",
      major: "پژوهشگری بالینی",
      university: "دانشگاه تهران",
    };
    for (const [index, item] of rejected.entries()) {
      const response = await sendUpdate(
        senderId,
        displayName,
        item.body,
        `reject-proposal-940621-${index}`,
      );
      expect(response.status).toBe(400);
      expect(response.body).toMatchObject({
        reason: "invalid_answer",
        action: "resume_intake",
        draft: {
          reference,
          offering: "thesis",
          step: "proposal",
          version: 4,
          answers: baselineAnswers,
        },
        question: {
          step: "proposal",
          kind: "file",
          prompt: "فایل پروپوزال خود را بارگذاری کنید",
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
      { current_step: "proposal", version: 4, answers: 3 },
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
      "resume-proposal-940621",
    );
    expect(resumed.status).toBe(200);
    expect(resumed.body).toMatchObject({
      view: "intake",
      draft: {
        reference,
        step: "proposal",
        version: 4,
        answers: baselineAnswers,
      },
      question: {
        step: "proposal",
        kind: "file",
        prompt: "فایل پروپوزال خود را بارگذاری کنید",
      },
    });

    const accepted = await sendUpdate(
      senderId,
      displayName,
      {
        text: `intake:answer:${reference}:proposal:4`,
        file_reference: validReference,
      },
      "accept-proposal-940621",
    );
    expect(accepted.status).toBe(200);
    expect(accepted.body).toMatchObject({
      view: "intake",
      draft: {
        reference,
        offering: "thesis",
        step: "findings",
        version: 5,
        answers: { ...baselineAnswers, proposal: validReference },
      },
      question: {
        step: "findings",
        kind: "choice",
        prompt: "آیا فصل یافته‌های پایان‌نامه شما نوشته شده است؟",
      },
    });
    expect(accepted.body.question.options).toEqual([
      { value: "yes", label: "بله" },
      { value: "no", label: "خیر" },
    ]);
    expect(accepted.body.buttons).toContainEqual({
      text: "بله",
      action: `intake:answer:${reference}:findings:5:yes`,
    });
    expect(accepted.body.buttons).toContainEqual({
      text: "خیر",
      action: `intake:answer:${reference}:findings:5:no`,
    });
  } finally {
    await client.end();
  }
});
