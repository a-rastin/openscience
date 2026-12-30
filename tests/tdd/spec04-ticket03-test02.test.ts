import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Research proposal requires a main researcher even when other names are supplied and a blank answer preserves the title and study type", async () => {
  const state = readHarnessState();
  const senderId = "940302";
  const displayName = "مشتری با نام دیگر 940302";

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
    await sendUpdate({ kind: "message", text: "/start" }, "start-940302");

    const started = await sendUpdate(
      { text: "intake:start:research_proposal" },
      "start-research-940302",
    );
    expect(started.status).toBe(200);
    const reference = started.body.draft.reference as string;

    const university = await sendUpdate(
      {
        text: `intake:answer:${reference}:university:1`,
        answer: "دانشگاه تبریز",
      },
      "university-940302",
    );
    expect(university.status).toBe(200);

    const title = "اثر ورزش بر سلامت سالمندان";
    const titled = await sendUpdate(
      { text: `intake:answer:${reference}:title:2`, answer: title },
      "title-940302",
    );
    expect(titled.status).toBe(200);

    const studyType = await sendUpdate(
      {
        text: `intake:answer:${reference}:study_type:3:cohort`,
      },
      "study-type-940302",
    );
    expect(studyType.status).toBe(200);
    expect(studyType.body.question).toMatchObject({
      step: "main_researcher",
      prompt: "نام و نام خانوادگی پژوهشگر اصلی را وارد کنید",
    });

    const otherFirst = await sendUpdate(
      {
        text: `intake:answer:${reference}:other_researchers:4`,
        answer: "پژوهشگر دوم",
      },
      "other-first-940302",
    );
    expect(otherFirst.status).toBe(409);
    expect(otherFirst.body).toMatchObject({
      reason: "intake_step_mismatch",
      action: "resume_intake",
      draft: {
        reference,
        step: "main_researcher",
        version: 4,
        answers: {
          university: "دانشگاه تبریز",
          title,
          study_type: "cohort",
        },
      },
      question: {
        step: "main_researcher",
        prompt: "نام و نام خانوادگی پژوهشگر اصلی را وارد کنید",
      },
    });

    const blank = await sendUpdate(
      {
        text: `intake:answer:${reference}:main_researcher:4`,
        answer: "   ",
      },
      "blank-main-researcher-940302",
    );
    expect(blank.status).toBe(400);
    expect(blank.body).toMatchObject({
      reason: "invalid_answer",
      action: "resume_intake",
      draft: {
        reference,
        step: "main_researcher",
        version: 4,
        answers: {
          university: "دانشگاه تبریز",
          title,
          study_type: "cohort",
        },
      },
      question: {
        step: "main_researcher",
        prompt: "نام و نام خانوادگی پژوهشگر اصلی را وارد کنید",
      },
    });

    const mainResearcher = "دکتر سارا محمدی";
    const answered = await sendUpdate(
      { kind: "message", text: mainResearcher },
      "main-researcher-940302",
    );
    expect(answered.status).toBe(200);
    expect(answered.body).toMatchObject({
      view: "intake",
      draft: {
        reference,
        step: "other_researchers",
        version: 5,
        answers: {
          university: "دانشگاه تبریز",
          title,
          study_type: "cohort",
          main_researcher: mainResearcher,
        },
      },
      question: {
        step: "other_researchers",
        prompt: "نام و نام خانوادگی سایر پژوهشگر(ان) را وارد کنید",
        required: false,
      },
    });

    const order = await client.query(
      `SELECT o.title, o.researcher_name
       FROM orders_order o
       JOIN orders_intakedraft d ON d.order_id = o.id
       WHERE d.reference = $1`,
      [reference],
    );
    expect(order.rows).toEqual([
      { title, researcher_name: mainResearcher },
    ]);
  } finally {
    await client.end();
  }
});
