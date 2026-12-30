import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Thesis proposal offers all ten study types, accepts the unknown choice and rejects unlisted choices without losing the title", async () => {
  const state = readHarnessState();
  const senderId = "940510";
  const displayName = "مشتری 940510";
  const studyTypeLabels = [
    "مشاهده‌ای",
    "گزارش مورد (Case Report)",
    "مجموعه موارد (Case Series)",
    "مقطعی (Cross-sectional)",
    "مورد-شاهدی (Case-control)",
    "هم‌گروهی (Cohort)",
    "آزمایشگاهی و پیش‌بالینی",
    "مداخله‌ای",
    "مروری",
    "نوع مطالعه را نمی‌دانم",
  ];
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
    await sendUpdate({ kind: "message", text: "/start" }, "start-940510");
    const started = await sendUpdate(
      { text: "intake:start:thesis_proposal" },
      "start-thesis-940510",
    );
    expect(started.status).toBe(200);
    const reference = started.body.draft.reference as string;

    await sendUpdate(
      {
        text: `intake:answer:${reference}:university:1`,
        answer: "دانشگاه صنعتی اصفهان",
      },
      "university-940510",
    );
    await sendUpdate(
      { text: `intake:answer:${reference}:degree:2:phd` },
      "degree-940510",
    );
    await sendUpdate(
      {
        text: `intake:answer:${reference}:major:3`,
        answer: "مهندسی مواد پیشرفته",
      },
      "major-940510",
    );
    const titleText = "سنتز نانومواد هوشمند برای ذخیره انرژی";
    const title = await sendUpdate(
      {
        text: `intake:answer:${reference}:title:4`,
        answer: titleText,
      },
      "title-940510",
    );
    expect(title.status).toBe(200);
    expect(title.body).toMatchObject({
      draft: { step: "study_type", version: 5 },
      question: {
        step: "study_type",
        kind: "choice",
        prompt: "نوع مطالعه خود را انتخاب کنید",
        required: true,
      },
    });

    const options = title.body.question.options as Array<{
      value: string;
      label: string;
    }>;
    expect(options.map((option) => option.label)).toEqual(studyTypeLabels);
    expect(new Set(options.map((option) => option.value)).size).toBe(10);
    const buttons = title.body.buttons as Array<{
      text: string;
      action: string;
    }>;
    for (const option of options) {
      expect(buttons).toContainEqual({
        text: option.label,
        action: `intake:answer:${reference}:study_type:5:${option.value}`,
      });
    }
    expect(buttons).toContainEqual({
      text: "نوع مطالعه را نمی‌دانم",
      action: `intake:answer:${reference}:study_type:5:unknown`,
    });
    expect(buttons).toContainEqual({
      text: "انصراف از فرم",
      action: `intake:discard:${reference}:5`,
    });
    expect(
      buttons.every(
        (button) =>
          Buffer.byteLength(button.action, "utf8") <= 64 &&
          (button.text === "PhD" || persian.test(button.text)),
      ),
    ).toBe(true);

    const rejectedCallback = await sendUpdate(
      { text: `intake:answer:${reference}:study_type:5:not-a-study-type` },
      "unknown-callback-940510",
    );
    expect(rejectedCallback.status).toBe(400);
    expect(rejectedCallback.body).toMatchObject({
      reason: "invalid_answer",
      action: "resume_intake",
      draft: {
        reference,
        step: "study_type",
        version: 5,
        answers: { title: titleText },
      },
      question: {
        step: "study_type",
        prompt: "نوع مطالعه خود را انتخاب کنید",
      },
    });
    expect(
      (rejectedCallback.body.question.options as Array<{ label: string }>).map(
        (option) => option.label,
      ),
    ).toEqual(studyTypeLabels);

    const rejectedText = await sendUpdate(
      { kind: "message", text: "نوع مطالعه نامعتبر" },
      "unknown-message-940510",
    );
    expect(rejectedText.status).toBe(400);
    expect(rejectedText.body).toMatchObject({
      reason: "invalid_answer",
      draft: {
        step: "study_type",
        version: 5,
        answers: { title: titleText },
      },
    });

    const storedTitle = await client.query(
      `SELECT o.title
       FROM orders_intakedraft d
       JOIN orders_order o ON o.id = d.order_id
       WHERE d.reference = $1`,
      [reference],
    );
    expect(storedTitle.rows).toEqual([{ title: titleText }]);

    const unknownButton = buttons.find(
      (button) => button.text === "نوع مطالعه را نمی‌دانم",
    )!;
    const acceptedUnknown = await sendUpdate(
      { text: unknownButton.action },
      "unknown-accepted-940510",
    );
    expect(acceptedUnknown.status).toBe(200);
    expect(acceptedUnknown.body).toMatchObject({
      draft: {
        step: "student",
        version: 6,
        answers: { title: titleText, study_type: "unknown" },
      },
      question: {
        step: "student",
        prompt: "نام و نام خانوادگی دانشجو را وارد کنید",
      },
    });

    const stored = await client.query(
      `SELECT a.field, a.value
       FROM orders_intakeanswer a
       JOIN orders_intakedraft d ON d.id = a.draft_id
       WHERE d.reference = $1 AND a.field IN ('title', 'study_type')
       ORDER BY a.field`,
      [reference],
    );
    expect(stored.rows).toEqual([
      { field: "study_type", value: "unknown" },
      { field: "title", value: titleText },
    ]);
  } finally {
    await client.end();
  }
});
