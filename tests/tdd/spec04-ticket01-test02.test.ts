import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Submitted university survives restart and cache loss at Degree while invalid input keeps the step and answers", async () => {
  const state = readHarnessState();
  const senderId = "940402";
  const displayName = "مشتری 940402";
  const persian = /[\u0600-\u06FF]/;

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
    await sendUpdate({ kind: "message", text: "/start" }, "start-940402");

    const started = await sendUpdate(
      { text: "intake:start:thesis_proposal" },
      "start-thesis-940402",
    );
    expect(started.status).toBe(200);
    const reference = started.body.draft.reference as string;

    const answered = await sendUpdate(
      {
        text: `intake:answer:${reference}:university:1`,
        answer: "دانشگاه تهران",
      },
      "answer-university-940402",
    );
    expect(answered.status).toBe(200);
    expect(answered.body).toMatchObject({
      view: "intake",
      draft: {
        reference,
        offering: "thesis_proposal",
        step: "degree",
        version: 2,
        answers: { university: "دانشگاه تهران" },
      },
      question: {
        step: "degree",
        kind: "choice",
        prompt: "مقطع تحصیلی خود را انتخاب کنید",
      },
    });
    expect(answered.body.message).toMatch(persian);
    expect(answered.body.message).toContain("مقطع تحصیلی خود را انتخاب کنید");
    const options = answered.body.question.options as Array<{
      value: string;
      label: string;
    }>;
    expect(options.map((option) => option.label)).toEqual([
      "دکتری فوق تخصصی بالینی",
      "دکتری تخصصی بالینی",
      "دکتری حرفه‌ای",
      "PhD",
      "کارشناسی ارشد",
    ]);
    const buttons = answered.body.buttons as Array<{
      text: string;
      action: string;
    }>;
    for (const option of options) {
      expect(buttons).toContainEqual({
        text: option.label,
        action: `intake:answer:${reference}:degree:2:${option.value}`,
      });
    }

    await control(
      `${state.telegramApiBaseUrl}/__control/restart-server`,
      "POST",
    );
    await control(`${state.telegramApiBaseUrl}/__control/queue`, "PUT", {
      clear: true,
    });

    const resumed = await sendUpdate(
      { text: `intake:resume:${reference}` },
      "resume-940402",
    );
    expect(resumed.status).toBe(200);
    expect(resumed.body).toMatchObject({
      draft: {
        reference,
        offering: "thesis_proposal",
        step: "degree",
        version: 2,
        answers: { university: "دانشگاه تهران" },
      },
      question: {
        step: "degree",
        prompt: "مقطع تحصیلی خود را انتخاب کنید",
      },
    });

    const invalid = await sendUpdate(
      {
        text: `intake:answer:${reference}:degree:2`,
        answer: "رشته نامعتبر",
      },
      "answer-invalid-degree-940402",
    );
    expect(invalid.status).toBe(400);
    expect(invalid.body).toMatchObject({
      reason: "invalid_answer",
      action: "resume_intake",
      draft: {
        reference,
        step: "degree",
        version: 2,
        answers: { university: "دانشگاه تهران" },
      },
      question: {
        step: "degree",
        prompt: "مقطع تحصیلی خود را انتخاب کنید",
      },
    });
    expect(
      (invalid.body.question.options as Array<{ label: string }>).map(
        (option) => option.label,
      ),
    ).toHaveLength(5);

    const stored = await client.query(
      `SELECT current_step, version, status FROM orders_intakedraft WHERE reference = $1`,
      [reference],
    );
    expect(stored.rows).toEqual([
      { current_step: "degree", version: 2, status: "active" },
    ]);
    const answers = await client.query(
      `SELECT a.field, a.value
       FROM orders_intakeanswer a
       JOIN orders_intakedraft d ON d.id = a.draft_id
       WHERE d.reference = $1`,
      [reference],
    );
    expect(answers.rows).toEqual([
      { field: "university", value: "دانشگاه تهران" },
    ]);
  } finally {
    await client.end();
  }
});
