import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

const STUDY_TYPE_LABELS = [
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

test("Research proposal asks university, project title and study type with ten choices while rejecting an unknown choice", async () => {
  const state = readHarnessState();
  const senderId = "940301";
  const displayName = "مشتری 940301";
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

  await control("PUT", {
    memberships: { [senderId]: { status: "member" } },
  });
  await sendUpdate({ kind: "message", text: "/start" }, "start-940301");

  const started = await sendUpdate(
    { text: "intake:start:research_proposal" },
    "start-research-940301",
  );
  expect(started.status).toBe(200);
  expect(started.body).toMatchObject({
    view: "intake",
    draft: {
      offering: "research_proposal",
      step: "university",
      version: 1,
      answers: {},
    },
    question: {
      step: "university",
      kind: "text",
      prompt: "نام دانشگاه محل انجام مطالعه را وارد کنید",
    },
  });
  expect(started.body.message).toMatch(persian);
  const reference = started.body.draft.reference as string;

  const university = await sendUpdate(
    {
      text: `intake:answer:${reference}:university:1`,
      answer: "دانشگاه علوم پزشکی تهران",
    },
    "university-940301",
  );
  expect(university.status).toBe(200);
  expect(university.body).toMatchObject({
    view: "intake",
    draft: {
      reference,
      offering: "research_proposal",
      step: "title",
      version: 2,
      answers: { university: "دانشگاه علوم پزشکی تهران" },
    },
    question: {
      step: "title",
      kind: "text",
      prompt: "عنوان طرح تحقیقاتی را وارد کنید",
    },
  });
  expect(university.body.message).toMatch(persian);
  expect(JSON.stringify(university.body)).not.toContain("مقطع تحصیلی");
  expect(JSON.stringify(university.body)).not.toContain("رشته تحصیلی");

  const title = "بررسی اثر خواب بر یادگیری دانشجویان";
  const titled = await sendUpdate(
    {
      text: `intake:answer:${reference}:title:2`,
      answer: title,
    },
    "title-940301",
  );
  expect(titled.status).toBe(200);
  expect(titled.body).toMatchObject({
    view: "intake",
    draft: {
      reference,
      offering: "research_proposal",
      step: "study_type",
      version: 3,
      answers: {
        university: "دانشگاه علوم پزشکی تهران",
        title,
      },
    },
    question: {
      step: "study_type",
      kind: "choice",
      prompt: "نوع مطالعه خود را انتخاب کنید",
    },
  });
  const options = titled.body.question.options as Array<{
    value: string;
    label: string;
  }>;
  expect(options.map((option) => option.label)).toEqual(STUDY_TYPE_LABELS);
  const buttons = titled.body.buttons as Array<{
    text: string;
    action: string;
  }>;
  expect(buttons[0]).toEqual({
    text: STUDY_TYPE_LABELS[0],
    action: expect.stringContaining(
      `intake:answer:${reference}:study_type:3:`,
    ),
  });
  expect(buttons.at(-1)).toEqual({
    text: "انصراف از فرم",
    action: `intake:discard:${reference}:3`,
  });
  expect(
    buttons
      .filter((button) => button.text !== STUDY_TYPE_LABELS[0])
      .every((button) => persian.test(button.text)),
  ).toBe(true);
  for (const forbidden of ["مقطع تحصیلی", "رشته تحصیلی", "استاد راهنما"]) {
    expect(JSON.stringify(titled.body)).not.toContain(forbidden);
  }

  const rejected = await sendUpdate(
    { text: `intake:answer:${reference}:study_type:3:not-a-study-type` },
    "unknown-study-type-callback-940301",
  );
  expect(rejected.status).toBe(400);
  expect(rejected.body).toMatchObject({
    reason: "invalid_answer",
    action: "resume_intake",
    draft: {
      reference,
      step: "study_type",
      version: 3,
      answers: {
        university: "دانشگاه علوم پزشکی تهران",
        title,
      },
    },
    question: {
      step: "study_type",
      prompt: "نوع مطالعه خود را انتخاب کنید",
    },
  });
  expect(
    (
      rejected.body.question.options as Array<{ label: string }>
    ).map((option) => option.label),
  ).toEqual(STUDY_TYPE_LABELS);

  const unknown = await sendUpdate(
    { kind: "message", text: "نوع مطالعه را نمی‌دانم" },
    "unknown-study-type-940301",
  );
  expect(unknown.status).toBe(200);
  expect(unknown.body).toMatchObject({
    view: "intake",
    draft: {
      reference,
      version: 4,
      answers: {
        university: "دانشگاه علوم پزشکی تهران",
        title,
        study_type: "unknown",
      },
    },
    question: {
      step: "main_researcher",
      kind: "text",
      prompt: "نام و نام خانوادگی پژوهشگر اصلی را وارد کنید",
    },
  });
});
