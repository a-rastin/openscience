import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Thesis writing requires university, one of five Degrees and an unfamiliar Major before the proposal upload prompt", async () => {
  const state = readHarnessState();
  const persian = /[\u0600-\u06FF]/;
  const degreeKeys = [
    "clinical_subspecialty",
    "clinical_specialty",
    "professional_doctorate",
    "phd",
    "masters",
  ];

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
        display_name: `مشتری ${senderId}`,
        chat_type: "private",
        kind: "callback",
        ...body,
      }),
    });
    return { status: response.status, body: await response.json() };
  };

  const senderIds = ["940611", "940612", "940613", "940614", "940615"];
  await control("PUT", {
    memberships: Object.fromEntries(
      senderIds.map((senderId) => [senderId, { status: "member" }]),
    ),
  });

  try {
    const [primary, ...others] = senderIds;
    await sendUpdate(primary, { kind: "message", text: "/start" }, "start-p");
    const started = await sendUpdate(
      primary,
      { text: "intake:start:thesis" },
      "start-thesis-p",
    );
    expect(started.status).toBe(200);
    expect(started.body).toMatchObject({
      view: "intake",
      draft: { offering: "thesis", step: "university", version: 1 },
      question: {
        step: "university",
        kind: "text",
        prompt: "نام دانشگاه محل تحصیل خود را وارد کنید",
      },
    });
    expect(started.body.message).toBe("نام دانشگاه محل تحصیل خود را وارد کنید");
    const reference = started.body.draft.reference as string;

    const missingUniversity = await sendUpdate(
      primary,
      {
        text: `intake:answer:${reference}:university:1`,
        answer: "   ",
      },
      "missing-university-p",
    );
    expect(missingUniversity.status).toBe(400);
    expect(missingUniversity.body).toMatchObject({
      reason: "invalid_answer",
      draft: { step: "university", version: 1, answers: {} },
      question: { step: "university" },
    });

    const university = await sendUpdate(
      primary,
      {
        text: `intake:answer:${reference}:university:1`,
        answer: "دانشگاه علامه طباطبایی",
      },
      "university-p",
    );
    expect(university.status).toBe(200);
    expect(university.body).toMatchObject({
      draft: { step: "degree", version: 2 },
      question: {
        step: "degree",
        kind: "choice",
        prompt: "مقطع تحصیلی خود را انتخاب کنید",
      },
    });
    const degreeOptions = university.body.question.options as Array<{
      label: string;
      value: string;
    }>;
    expect(degreeOptions.map((option) => option.label)).toEqual([
      "دکتری فوق تخصصی بالینی",
      "دکتری تخصصی بالینی",
      "دکتری حرفه‌ای",
      "PhD",
      "کارشناسی ارشد",
    ]);
    expect(degreeOptions.map((option) => option.value).sort()).toEqual(
      [...degreeKeys].sort(),
    );

    const invalidDegree = await sendUpdate(
      primary,
      {
        text: `intake:answer:${reference}:degree:2`,
        answer: "مقطع نامعتبر",
      },
      "invalid-degree-p",
    );
    expect(invalidDegree.status).toBe(400);
    expect(invalidDegree.body).toMatchObject({
      reason: "invalid_answer",
      draft: {
        step: "degree",
        version: 2,
        answers: { university: "دانشگاه علامه طباطبایی" },
      },
      question: { step: "degree" },
    });

    const degree = await sendUpdate(
      primary,
      {
        text: `intake:answer:${reference}:degree:2:${degreeKeys[0]}`,
      },
      "degree-p",
    );
    expect(degree.status).toBe(200);
    expect(degree.body).toMatchObject({
      draft: {
        step: "major",
        version: 3,
        answers: {
          university: "دانشگاه علامه طباطبایی",
          degree: degreeKeys[0],
        },
      },
      question: {
        step: "major",
        kind: "text",
        prompt: "نام رشته تحصیلی خود را وارد کنید",
      },
    });

    const missingMajor = await sendUpdate(
      primary,
      { text: `intake:answer:${reference}:major:3`, answer: "" },
      "missing-major-p",
    );
    expect(missingMajor.status).toBe(400);
    expect(missingMajor.body).toMatchObject({
      reason: "invalid_answer",
      draft: { step: "major", version: 3 },
      question: { step: "major" },
    });

    const majorText = "مهندسی هوافضای بین‌رشته‌ای";
    const major = await sendUpdate(
      primary,
      { text: `intake:answer:${reference}:major:3`, answer: majorText },
      "major-p",
    );
    expect(major.status).toBe(200);
    expect(major.body).toMatchObject({
      view: "intake",
      draft: {
        step: "proposal",
        version: 4,
        answers: {
          university: "دانشگاه علامه طباطبایی",
          degree: degreeKeys[0],
          major: majorText,
        },
      },
      question: {
        step: "proposal",
        kind: "file",
        prompt: "فایل پروپوزال خود را بارگذاری کنید",
      },
    });
    expect(major.body.message).toMatch(persian);
    expect(major.body.message).toContain("فایل پروپوزال خود را بارگذاری کنید");

    for (let index = 0; index < others.length; index += 1) {
      const senderId = others[index];
      const degreeKey = degreeKeys[index + 1];
      await sendUpdate(
        senderId,
        { kind: "message", text: "/start" },
        `start-${senderId}`,
      );
      const startedOther = await sendUpdate(
        senderId,
        { text: "intake:start:thesis" },
        `start-thesis-${senderId}`,
      );
      expect(startedOther.status).toBe(200);
      const otherReference = startedOther.body.draft.reference as string;
      const otherUniversity = await sendUpdate(
        senderId,
        {
          text: `intake:answer:${otherReference}:university:1`,
          answer: "دانشگاه فردوسی مشهد",
        },
        `university-${senderId}`,
      );
      expect(otherUniversity.status).toBe(200);
      const otherDegree = await sendUpdate(
        senderId,
        {
          text: `intake:answer:${otherReference}:degree:2:${degreeKey}`,
        },
        `degree-${senderId}`,
      );
      expect(otherDegree.status).toBe(200);
      const otherMajor = await sendUpdate(
        senderId,
        {
          text: `intake:answer:${otherReference}:major:3`,
          answer: majorText,
        },
        `major-${senderId}`,
      );
      expect(otherMajor.status).toBe(200);
      expect(otherMajor.body).toMatchObject({
        view: "intake",
        draft: {
          offering: "thesis",
          step: "proposal",
          version: 4,
          answers: { degree: degreeKey, major: majorText },
        },
        question: {
          step: "proposal",
          kind: "file",
          prompt: "فایل پروپوزال خود را بارگذاری کنید",
        },
      });
    }
  } finally {
    await control("PUT", { memberships: {} });
  }
});
