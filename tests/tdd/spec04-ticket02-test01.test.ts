import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Thesis proposal intake asks required questions in order, keeps missing answers on the question and saves the title", async () => {
  const state = readHarnessState();
  const senderId = "940701";
  const displayName = "مشتری 940701";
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

  const answer = async (
    reference: string,
    step: string,
    version: number,
    value: string,
    retryKey: string,
  ) =>
    sendUpdate(
      {
        text: `intake:answer:${reference}:${step}:${version}`,
        answer: value,
      },
      retryKey,
    );

  const choose = async (
    reference: string,
    step: string,
    version: number,
    value: string,
    retryKey: string,
  ) =>
    sendUpdate(
      {
        text: `intake:answer:${reference}:${step}:${version}:${value}`,
      },
      retryKey,
    );

  const expectMissingKeepsStep = (
    result: { status: number; body: Record<string, any> },
    expected: {
      step: string;
      version: number;
      prompt: string;
      answers: Record<string, string>;
    },
  ) => {
    expect(result.status).toBe(400);
    expect(result.body).toMatchObject({
      reason: "invalid_answer",
      action: "resume_intake",
      draft: {
        step: expected.step,
        version: expected.version,
        answers: expected.answers,
      },
      question: {
        step: expected.step,
        prompt: expected.prompt,
      },
    });
    expect(result.body.message).toMatch(persian);
    expect(result.body.message).toContain(expected.prompt);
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
    await sendUpdate({ kind: "message", text: "/start" }, "start-940701");

    const started = await sendUpdate(
      { text: "intake:start:thesis_proposal" },
      "start-thesis-940701",
    );
    expect(started.status).toBe(200);
    expect(started.body.question).toEqual({
      step: "university",
      kind: "text",
      prompt: "نام دانشگاه محل تحصیل خود را وارد کنید",
      required: true,
    });
    const reference = started.body.draft.reference as string;

    const missingUniversity = await answer(
      reference,
      "university",
      1,
      "",
      "answer-university-empty-940701",
    );
    expectMissingKeepsStep(missingUniversity, {
      step: "university",
      version: 1,
      prompt: "نام دانشگاه محل تحصیل خود را وارد کنید",
      answers: {},
    });
    const university = await answer(
      reference,
      "university",
      1,
      "دانشگاه علوم پزشکی تهران",
      "answer-university-940701",
    );
    expect(university.status).toBe(200);
    expect(university.body).toMatchObject({
      draft: { step: "degree", version: 2 },
      question: {
        step: "degree",
        kind: "choice",
        prompt: "مقطع تحصیلی خود را انتخاب کنید",
        required: true,
      },
    });

    const missingDegree = await answer(
      reference,
      "degree",
      2,
      "",
      "answer-degree-empty-940701",
    );
    expectMissingKeepsStep(missingDegree, {
      step: "degree",
      version: 2,
      prompt: "مقطع تحصیلی خود را انتخاب کنید",
      answers: { university: "دانشگاه علوم پزشکی تهران" },
    });
    const degree = await choose(
      reference,
      "degree",
      2,
      "masters",
      "answer-degree-940701",
    );
    expect(degree.status).toBe(200);
    expect(degree.body).toMatchObject({
      draft: { step: "major", version: 3 },
      question: {
        step: "major",
        kind: "text",
        prompt: "نام رشته تحصیلی خود را وارد کنید",
        required: true,
      },
    });

    const missingMajor = await answer(
      reference,
      "major",
      3,
      "   ",
      "answer-major-empty-940701",
    );
    expectMissingKeepsStep(missingMajor, {
      step: "major",
      version: 3,
      prompt: "نام رشته تحصیلی خود را وارد کنید",
      answers: {
        university: "دانشگاه علوم پزشکی تهران",
        degree: "masters",
      },
    });
    const major = await answer(
      reference,
      "major",
      3,
      "زیست‌فناوری میان‌رشته‌ای نوین",
      "answer-major-940701",
    );
    expect(major.status).toBe(200);
    expect(major.body).toMatchObject({
      draft: { step: "title", version: 4 },
      question: {
        step: "title",
        kind: "text",
        prompt: "عنوان پروپوزال خود را وارد کنید",
        required: true,
      },
    });

    const missingTitle = await answer(
      reference,
      "title",
      4,
      "",
      "answer-title-empty-940701",
    );
    expectMissingKeepsStep(missingTitle, {
      step: "title",
      version: 4,
      prompt: "عنوان پروپوزال خود را وارد کنید",
      answers: {
        university: "دانشگاه علوم پزشکی تهران",
        degree: "masters",
        major: "زیست‌فناوری میان‌رشته‌ای نوین",
      },
    });
    const title = await answer(
      reference,
      "title",
      4,
      "عنوان پروپوزال پایان‌نامه من",
      "answer-title-940701",
    );
    expect(title.status).toBe(200);
    expect(title.body).toMatchObject({
      draft: {
        step: "study_type",
        version: 5,
        answers: { title: "عنوان پروپوزال پایان‌نامه من" },
      },
      question: {
        step: "study_type",
        kind: "choice",
        prompt: "نوع مطالعه خود را انتخاب کنید",
        required: true,
      },
    });

    const savedTitle = await client.query(
      `SELECT o.title, o.degree_id = d.id AS degree_matches
       FROM orders_order o
       JOIN orders_intakedraft r ON r.order_id = o.id
       JOIN catalog_degree d ON d.key = 'masters'
       WHERE r.reference = $1`,
      [reference],
    );
    expect(savedTitle.rows).toEqual([
      { title: "عنوان پروپوزال پایان‌نامه من", degree_matches: true },
    ]);

    const studyType = await choose(
      reference,
      "study_type",
      5,
      "cohort",
      "answer-study-type-940701",
    );
    expect(studyType.status).toBe(200);
    expect(studyType.body).toMatchObject({
      draft: { step: "student", version: 6 },
      question: {
        step: "student",
        kind: "text",
        prompt: "نام و نام خانوادگی دانشجو را وارد کنید",
        required: true,
      },
    });

    const missingStudent = await answer(
      reference,
      "student",
      6,
      "",
      "answer-student-empty-940701",
    );
    expectMissingKeepsStep(missingStudent, {
      step: "student",
      version: 6,
      prompt: "نام و نام خانوادگی دانشجو را وارد کنید",
      answers: {
        university: "دانشگاه علوم پزشکی تهران",
        degree: "masters",
        major: "زیست‌فناوری میان‌رشته‌ای نوین",
        title: "عنوان پروپوزال پایان‌نامه من",
        study_type: "cohort",
      },
    });
    const student = await answer(
      reference,
      "student",
      6,
      "سارا محمدی",
      "answer-student-940701",
    );
    expect(student.status).toBe(200);
    expect(student.body).toMatchObject({
      draft: { step: "supervisors", version: 7 },
      question: {
        step: "supervisors",
        kind: "text",
        prompt: "نام استاد(ان) راهنما خود را وارد کنید",
        required: true,
      },
    });

    const missingSupervisors = await answer(
      reference,
      "supervisors",
      7,
      "",
      "answer-supervisors-empty-940701",
    );
    expectMissingKeepsStep(missingSupervisors, {
      step: "supervisors",
      version: 7,
      prompt: "نام استاد(ان) راهنما خود را وارد کنید",
      answers: {
        university: "دانشگاه علوم پزشکی تهران",
        degree: "masters",
        major: "زیست‌فناوری میان‌رشته‌ای نوین",
        title: "عنوان پروپوزال پایان‌نامه من",
        study_type: "cohort",
        student: "سارا محمدی",
      },
    });
    const supervisors = await answer(
      reference,
      "supervisors",
      7,
      "دکتر رضایی و دکتر احمدی",
      "answer-supervisors-940701",
    );
    expect(supervisors.status).toBe(200);
    expect(supervisors.body).toMatchObject({
      draft: { step: "advisors", version: 8 },
      question: {
        step: "advisors",
        kind: "text",
        prompt: "نام استاد(ان) مشاور خود را وارد کنید",
        required: false,
      },
    });

    const advisors = await answer(
      reference,
      "advisors",
      8,
      "دکتر مشاور",
      "answer-advisors-940701",
    );
    expect(advisors.status).toBe(200);
    expect(advisors.body).toMatchObject({
      draft: { step: "instructions", version: 9 },
    });
    const instructionsSkipped = await answer(
      reference,
      "instructions",
      9,
      null,
      "answer-instructions-skip-940701",
    );
    expect(instructionsSkipped.status).toBe(200);
    expect(instructionsSkipped.body).toMatchObject({
      draft: { step: "discount_code", version: 10 },
    });
    const completed = await answer(
      reference,
      "discount_code",
      10,
      null,
      "answer-discount-skip-940701",
    );
    expect(completed.status).toBe(200);
    expect(completed.body).toMatchObject({
      view: "intake_completed",
      message: expect.stringContaining("فرم سفارش تکمیل شد."),
      draft: {
        reference,
        offering: "thesis_proposal",
        step: "completed",
        version: 11,
      },
    });
    expect(completed.body.message).toMatch(persian);

    const stored = await client.query(
      `SELECT d.status, d.current_step, d.version, o.title
       FROM orders_intakedraft d
       JOIN orders_order o ON o.id = d.order_id
       WHERE d.reference = $1`,
      [reference],
    );
    expect(stored.rows).toEqual([
      {
        status: "completed",
        current_step: "completed",
        version: 11,
        title: "عنوان پروپوزال پایان‌نامه من",
      },
    ]);

    const answers = await client.query(
      `SELECT a.field, a.value
       FROM orders_intakeanswer a
       JOIN orders_intakedraft d ON d.id = a.draft_id
       WHERE d.reference = $1
       ORDER BY a.field`,
      [reference],
    );
    expect(answers.rows).toEqual([
      { field: "advisors", value: "دکتر مشاور" },
      { field: "degree", value: "masters" },
      { field: "discount_code", value: "" },
      { field: "instructions", value: "" },
      { field: "major", value: "زیست‌فناوری میان‌رشته‌ای نوین" },
      { field: "student", value: "سارا محمدی" },
      { field: "study_type", value: "cohort" },
      { field: "supervisors", value: "دکتر رضایی و دکتر احمدی" },
      { field: "title", value: "عنوان پروپوزال پایان‌نامه من" },
      { field: "university", value: "دانشگاه علوم پزشکی تهران" },
    ]);
  } finally {
    await client.end();
  }
});
