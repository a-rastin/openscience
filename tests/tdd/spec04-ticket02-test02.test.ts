import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("All five Degrees keep an unfamiliar Major and preserve the chosen Degree when base prices match", async () => {
  const state = readHarnessState();
  const degrees = [
    { key: "clinical_subspecialty", title: "دکتری فوق تخصصی بالینی" },
    { key: "clinical_specialty", title: "دکتری تخصصی بالینی" },
    { key: "professional_doctorate", title: "دکتری حرفه‌ای" },
    { key: "phd", title: "PhD" },
    { key: "masters", title: "کارشناسی ارشد" },
  ];
  const senders = degrees.map((_, index) => ({
    senderId: String(940702 + index),
    displayName: `مشتری ${940702 + index}`,
    degree: degrees[index],
  }));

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
    senderId: string,
    displayName: string,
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
      memberships: Object.fromEntries(
        senders.map((sender) => [sender.senderId, { status: "member" }]),
      ),
    });

    const references: Record<string, string> = {};
    for (const sender of senders) {
      await sendUpdate(
        sender.senderId,
        sender.displayName,
        { kind: "message", text: "/start" },
        `start-${sender.senderId}`,
      );
      const started = await sendUpdate(
        sender.senderId,
        sender.displayName,
        { text: "intake:start:thesis_proposal" },
        `start-thesis-${sender.senderId}`,
      );
      expect(started.status).toBe(200);
      const reference = started.body.draft.reference as string;
      references[sender.degree.key] = reference;

      const university = await sendUpdate(
        sender.senderId,
        sender.displayName,
        {
          text: `intake:answer:${reference}:university:1`,
          answer: "دانشگاه ملی نوین",
        },
        `university-${sender.senderId}`,
      );
      expect(university.status).toBe(200);
      expect(
        (
          university.body.question.options as Array<{
            value: string;
            label: string;
          }>
        ).map((option) => ({ value: option.value, label: option.label })),
      ).toEqual(
        degrees.map((degree) => ({
          value: degree.key,
          label: degree.title,
        })),
      );

      const degree = await sendUpdate(
        sender.senderId,
        sender.displayName,
        { text: `intake:answer:${reference}:degree:2:${sender.degree.key}` },
        `degree-${sender.senderId}`,
      );
      expect(degree.status).toBe(200);
      expect(degree.body).toMatchObject({
        draft: {
          step: "major",
          version: 3,
          answers: {
            university: "دانشگاه ملی نوین",
            degree: sender.degree.key,
          },
        },
      });

      const majorText = `رشته میان‌رشته‌ای نوین ${sender.degree.key}`;
      const major = await sendUpdate(
        sender.senderId,
        sender.displayName,
        {
          text: `intake:answer:${reference}:major:3`,
          answer: majorText,
        },
        `major-${sender.senderId}`,
      );
      expect(major.status).toBe(200);
      expect(major.body).toMatchObject({
        draft: {
          step: "title",
          version: 4,
          answers: {
            university: "دانشگاه ملی نوین",
            degree: sender.degree.key,
            major: majorText,
          },
        },
      });
    }

    const equalRates = await client.query(
      `SELECT d.key, r.base_price
       FROM catalog_rate r
       JOIN catalog_degree d ON d.id = r.degree_id
       JOIN catalog_offering o ON o.id = r.offering_id
       WHERE o.key = 'thesis_proposal'
         AND d.key IN ('professional_doctorate', 'phd')
       ORDER BY d.key`,
    );
    expect(equalRates.rows).toEqual([
      { key: "phd", base_price: 800 },
      { key: "professional_doctorate", base_price: 800 },
    ]);

    const stored = await client.query(
      `SELECT d.reference, deg.key AS degree, o.title
       FROM orders_intakedraft d
       JOIN orders_order o ON o.id = d.order_id
       JOIN catalog_degree deg ON deg.id = o.degree_id
       WHERE d.reference = ANY($1)
       ORDER BY deg.position`,
      [Object.values(references)],
    );
    expect(stored.rows).toEqual([
      { reference: references.clinical_subspecialty, degree: "clinical_subspecialty", title: "" },
      { reference: references.clinical_specialty, degree: "clinical_specialty", title: "" },
      { reference: references.professional_doctorate, degree: "professional_doctorate", title: "" },
      { reference: references.phd, degree: "phd", title: "" },
      { reference: references.masters, degree: "masters", title: "" },
    ]);

    const storedAnswers = await client.query(
      `SELECT d.reference, a.field, a.value
       FROM orders_intakeanswer a
       JOIN orders_intakedraft d ON d.id = a.draft_id
       WHERE d.reference = ANY($1) AND a.field IN ('degree', 'major')
       ORDER BY d.reference, a.field`,
      [Object.values(references)],
    );
    const answersByReference = new Map<
      string,
      { degree?: string; major?: string }
    >();
    for (const row of storedAnswers.rows) {
      const existing = answersByReference.get(row.reference) ?? {};
      existing[row.field as "degree" | "major"] = row.value;
      answersByReference.set(row.reference, existing);
    }
    for (const sender of senders) {
      expect(answersByReference.get(references[sender.degree.key])).toEqual({
        degree: sender.degree.key,
        major: `رشته میان‌رشته‌ای نوین ${sender.degree.key}`,
      });
    }

    const completing = senders.find(
      (sender) => sender.degree.key === "professional_doctorate",
    )!;
    const completingReference = references.professional_doctorate;
    const title = await sendUpdate(
      completing.senderId,
      completing.displayName,
      {
        text: `intake:answer:${completingReference}:title:4`,
        answer: "عنوان پروپوزال درجه حرفه‌ای",
      },
      `title-${completing.senderId}`,
    );
    expect(title.status).toBe(200);
    const studyType = await sendUpdate(
      completing.senderId,
      completing.displayName,
      {
        text: `intake:answer:${completingReference}:study_type:5:unknown`,
      },
      `study-type-${completing.senderId}`,
    );
    expect(studyType.status).toBe(200);
    const student = await sendUpdate(
      completing.senderId,
      completing.displayName,
      {
        text: `intake:answer:${completingReference}:student:6`,
        answer: "علی رضایی",
      },
      `student-${completing.senderId}`,
    );
    expect(student.status).toBe(200);
    const supervisors = await sendUpdate(
      completing.senderId,
      completing.displayName,
      {
        text: `intake:answer:${completingReference}:supervisors:7`,
        answer: "دکتر ناظمی",
      },
      `supervisors-${completing.senderId}`,
    );
    expect(supervisors.status).toBe(200);
    const advisors = await sendUpdate(
      completing.senderId,
      completing.displayName,
      {
        text: `intake:answer:${completingReference}:advisors:8`,
        answer: "",
      },
      `advisors-${completing.senderId}`,
    );
    expect(advisors.status).toBe(200);
    expect(advisors.body).toMatchObject({
      draft: { reference: completingReference, step: "instructions", version: 9 },
    });
    const instructionsSkipped = await sendUpdate(
      completing.senderId,
      completing.displayName,
      { text: `intake:answer:${completingReference}:instructions:9` },
      `instructions-${completing.senderId}`,
    );
    expect(instructionsSkipped.status).toBe(200);
    expect(instructionsSkipped.body).toMatchObject({
      draft: { reference: completingReference, step: "discount_code", version: 10 },
    });
    const completedForm = await sendUpdate(
      completing.senderId,
      completing.displayName,
      { text: `intake:answer:${completingReference}:discount_code:10` },
      `discount-${completing.senderId}`,
    );
    expect(completedForm.status).toBe(200);
    expect(completedForm.body).toMatchObject({
      view: "intake_completed",
      draft: { reference: completingReference, step: "completed", version: 11 },
    });

    const completed = await client.query(
      `SELECT o.title, o.intake_completed, deg.key AS degree
       FROM orders_order o
       JOIN orders_intakedraft d ON d.order_id = o.id
       JOIN catalog_degree deg ON deg.id = o.degree_id
       WHERE d.reference = $1`,
      [completingReference],
    );
    expect(completed.rows).toEqual([
      {
        title: "عنوان پروپوزال درجه حرفه‌ای",
        intake_completed: true,
        degree: "professional_doctorate",
      },
    ]);
  } finally {
    await client.end();
  }
});
