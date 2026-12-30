import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Thesis proposal accepts one or more supervisors and resumes student and supervisors before advisors are supplied or skipped", async () => {
  const state = readHarnessState();
  const supplied = {
    senderId: "940720",
    displayName: "مشتری 940720",
    student: "مریم احمدی",
    supervisors: "دکتر رضایی، دکتر اکبری",
    advisors: "دکتر مشاور",
  };
  const skipped = {
    senderId: "940721",
    displayName: "مشتری 940721",
    student: "حسین کریمی",
    supervisors: "دکتر ناظمی",
    advisors: "",
  };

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
    sender: { senderId: string; displayName: string },
    body: Record<string, unknown>,
    retryKey: string,
  ) => {
    const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${state.botApiToken}`,
        "Content-Type": "application/json",
        "X-Telegram-Sender-Id": sender.senderId,
        "Idempotency-Key": retryKey,
      },
      body: JSON.stringify({
        display_name: sender.displayName,
        chat_type: "private",
        kind: "callback",
        ...body,
      }),
    });
    return { status: response.status, body: await response.json() };
  };

  const reachAdvisors = async (sender: typeof supplied) => {
    await sendUpdate(
      sender,
      { kind: "message", text: "/start" },
      `start-${sender.senderId}`,
    );
    const started = await sendUpdate(
      sender,
      { text: "intake:start:thesis_proposal" },
      `start-thesis-${sender.senderId}`,
    );
    expect(started.status).toBe(200);
    const reference = started.body.draft.reference as string;
    const steps: Array<[Record<string, unknown>, string]> = [
      [
        {
          text: `intake:answer:${reference}:university:1`,
          answer: "دانشگاه تهران",
        },
        `university-${sender.senderId}`,
      ],
      [
        { text: `intake:answer:${reference}:degree:2:masters` },
        `degree-${sender.senderId}`,
      ],
      [
        {
          text: `intake:answer:${reference}:major:3`,
          answer: "روان‌شناسی شناختی",
        },
        `major-${sender.senderId}`,
      ],
      [
        {
          text: `intake:answer:${reference}:title:4`,
          answer: `پروپوزال ${sender.student}`,
        },
        `title-${sender.senderId}`,
      ],
      [
        { text: `intake:answer:${reference}:study_type:5:cross_sectional` },
        `study-type-${sender.senderId}`,
      ],
      [
        {
          text: `intake:answer:${reference}:student:6`,
          answer: sender.student,
        },
        `student-${sender.senderId}`,
      ],
      [
        {
          text: `intake:answer:${reference}:supervisors:7`,
          answer: sender.supervisors,
        },
        `supervisors-${sender.senderId}`,
      ],
    ];
    let last: { status: number; body: Record<string, any> } | undefined;
    for (const [body, retryKey] of steps) {
      last = await sendUpdate(sender, body, retryKey);
      expect(last.status).toBe(200);
    }
    expect(last!.body).toMatchObject({
      draft: {
        reference,
        offering: "thesis_proposal",
        step: "advisors",
        version: 8,
        answers: {
          university: "دانشگاه تهران",
          degree: "masters",
          major: "روان‌شناسی شناختی",
          title: `پروپوزال ${sender.student}`,
          study_type: "cross_sectional",
          student: sender.student,
          supervisors: sender.supervisors,
        },
      },
      question: {
        step: "advisors",
        kind: "text",
        prompt: "نام استاد(ان) مشاور خود را وارد کنید",
        required: false,
      },
    });
    const buttons = last!.body.buttons as Array<{
      text: string;
      action: string;
    }>;
    expect(buttons).toContainEqual({
      text: "رد کردن",
      action: `intake:answer:${reference}:advisors:8`,
    });
    expect(buttons).toContainEqual({
      text: "انصراف از فرم",
      action: `intake:discard:${reference}:8`,
    });
    expect(
      buttons.every(
        (button) => Buffer.byteLength(button.action, "utf8") <= 64,
      ),
    ).toBe(true);
    return { reference, buttons };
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
        [supplied.senderId]: { status: "member" },
        [skipped.senderId]: { status: "member" },
      },
    });

    const suppliedReached = await reachAdvisors(supplied);
    const skippedReached = await reachAdvisors(skipped);

    await control(
      `${state.telegramApiBaseUrl}/__control/restart-server`,
      "POST",
    );
    await control(`${state.telegramApiBaseUrl}/__control/queue`, "PUT", {
      clear: true,
    });

    const suppliedResumed = await sendUpdate(
      supplied,
      { text: `intake:resume:${suppliedReached.reference}` },
      `resume-${supplied.senderId}`,
    );
    const skippedResumed = await sendUpdate(
      skipped,
      { text: `intake:resume:${skippedReached.reference}` },
      `resume-${skipped.senderId}`,
    );
    expect(suppliedResumed.status).toBe(200);
    expect(skippedResumed.status).toBe(200);
    expect(suppliedResumed.body).toMatchObject({
      draft: {
        reference: suppliedReached.reference,
        step: "advisors",
        version: 8,
        answers: {
          student: supplied.student,
          supervisors: supplied.supervisors,
        },
      },
    });
    expect(skippedResumed.body).toMatchObject({
      draft: {
        reference: skippedReached.reference,
        step: "advisors",
        version: 8,
        answers: {
          student: skipped.student,
          supervisors: skipped.supervisors,
        },
      },
    });

    const resumedOwnership = await client.query(
      `SELECT d.reference,
              c.telegram_id AS owner,
              (SELECT a.value #>> '{}' FROM orders_intakeanswer a
               WHERE a.draft_id = d.id AND a.field = 'student') AS student,
              (SELECT a.value #>> '{}' FROM orders_intakeanswer a
               WHERE a.draft_id = d.id AND a.field = 'supervisors') AS supervisors
       FROM orders_intakedraft d
       JOIN access_customer c ON c.id = d.customer_id
       WHERE d.reference = ANY($1)
       ORDER BY c.telegram_id`,
      [[suppliedReached.reference, skippedReached.reference]],
    );
    expect(resumedOwnership.rows).toEqual([
      {
        reference: suppliedReached.reference,
        owner: supplied.senderId,
        student: supplied.student,
        supervisors: supplied.supervisors,
      },
      {
        reference: skippedReached.reference,
        owner: skipped.senderId,
        student: skipped.student,
        supervisors: skipped.supervisors,
      },
    ]);

    const suppliedResult = await sendUpdate(
      supplied,
      {
        text: `intake:answer:${suppliedReached.reference}:advisors:8`,
        answer: supplied.advisors,
      },
      `advisors-supplied-${supplied.senderId}`,
    );
    expect(suppliedResult.status).toBe(200);
    expect(suppliedResult.body).toMatchObject({
      view: "intake",
      draft: {
        reference: suppliedReached.reference,
        step: "instructions",
        version: 9,
        answers: {
          student: supplied.student,
          supervisors: supplied.supervisors,
          advisors: supplied.advisors,
        },
      },
    });

    const resumedSkipButton = (
      skippedResumed.body.buttons as Array<{ text: string; action: string }>
    ).find((button) => button.text === "رد کردن")!;
    const skippedResult = await sendUpdate(
      skipped,
      { text: resumedSkipButton.action },
      `advisors-skipped-${skipped.senderId}`,
    );
    expect(skippedResult.status).toBe(200);
    expect(skippedResult.body).toMatchObject({
      view: "intake",
      draft: {
        reference: skippedReached.reference,
        step: "instructions",
        version: 9,
        answers: {
          student: skipped.student,
          supervisors: skipped.supervisors,
          advisors: "",
        },
      },
    });

    for (const [sender, reference] of [
      [supplied, suppliedReached.reference],
      [skipped, skippedReached.reference],
    ] as const) {
      const instructionsSkipped = await sendUpdate(
        sender,
        { text: `intake:answer:${reference}:instructions:9` },
        `instructions-${sender.senderId}`,
      );
      expect(instructionsSkipped.status).toBe(200);
      expect(instructionsSkipped.body.draft.step).toBe("discount_code");
      const completed = await sendUpdate(
        sender,
        { text: `intake:answer:${reference}:discount_code:10` },
        `discount-${sender.senderId}`,
      );
      expect(completed.status).toBe(200);
      expect(completed.body).toMatchObject({
        view: "intake_completed",
        draft: { step: "completed", version: 11 },
      });
    }

    const stored = await client.query(
      `SELECT d.reference,
              c.telegram_id AS owner,
              o.intake_completed,
              (SELECT a.value #>> '{}' FROM orders_intakeanswer a
               WHERE a.draft_id = d.id AND a.field = 'student') AS student,
              (SELECT a.value #>> '{}' FROM orders_intakeanswer a
               WHERE a.draft_id = d.id AND a.field = 'supervisors') AS supervisors,
              (SELECT a.value #>> '{}' FROM orders_intakeanswer a
               WHERE a.draft_id = d.id AND a.field = 'advisors') AS advisors
       FROM orders_intakedraft d
       JOIN access_customer c ON c.id = d.customer_id
       JOIN orders_order o ON o.id = d.order_id
       WHERE d.reference = ANY($1)
       ORDER BY c.telegram_id`,
      [[suppliedReached.reference, skippedReached.reference]],
    );
    expect(stored.rows).toEqual([
      {
        reference: suppliedReached.reference,
        owner: supplied.senderId,
        intake_completed: true,
        student: supplied.student,
        supervisors: supplied.supervisors,
        advisors: supplied.advisors,
      },
      {
        reference: skippedReached.reference,
        owner: skipped.senderId,
        intake_completed: true,
        student: skipped.student,
        supervisors: skipped.supervisors,
        advisors: skipped.advisors,
      },
    ]);
  } finally {
    await client.end();
  }
});
