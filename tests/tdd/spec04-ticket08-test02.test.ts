import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Extra instructions accept 500 words and reject 501 words and attachments while keeping earlier answers and allowing correction or skip", async () => {
  const state = readHarnessState();
  const correctingSenderId = "940811";
  const skippingSenderId = "940812";
  const words500 = Array(500).fill("کلمه").join(" ");
  const words501 = Array(501).fill("کلمه").join(" ");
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

  const answer = async (
    senderId: string,
    reference: string,
    step: string,
    version: number,
    value: string | null,
    retryKey: string,
  ) => {
    const body: Record<string, unknown> = {
      text: `intake:answer:${reference}:${step}:${version}`,
    };
    if (value !== null) body.answer = value;
    return sendUpdate(senderId, body, retryKey);
  };

  const reachInstructions = async (senderId: string) => {
    await sendUpdate(
      senderId,
      { kind: "message", text: "/start" },
      `start-${senderId}`,
    );
    const started = await sendUpdate(
      senderId,
      { text: "intake:start:thesis_proposal" },
      `start-thesis-proposal-${senderId}`,
    );
    expect(started.status).toBe(200);
    const reference = started.body.draft.reference as string;
    for (const [step, version, value] of [
      ["university", 1, "دانشگاه تهران"],
      ["degree", 2, "masters"],
      ["major", 3, "پزشکی"],
      ["title", 4, "عنوان پروپوزال پایان‌نامه"],
      ["study_type", 5, "cohort"],
      ["student", 6, "علی رضایی"],
      ["supervisors", 7, "دکتر مریم احمدی"],
    ] as const) {
      const response = await answer(
        senderId,
        reference,
        step,
        version,
        value,
        `${step}-${senderId}`,
      );
      expect(response.status).toBe(200);
    }
    const skipped = await answer(
      senderId,
      reference,
      "advisors",
      8,
      null,
      `advisors-${senderId}`,
    );
    expect(skipped.status).toBe(200);
    expect(skipped.body).toMatchObject({
      draft: { reference, step: "instructions", version: 9 },
      question: {
        step: "instructions",
        prompt: "توضیحات اضافه خود را وارد کنید",
        required: false,
      },
    });
    return reference;
  };

  const earlierAnswers = {
    university: "دانشگاه تهران",
    degree: "masters",
    major: "پزشکی",
    title: "عنوان پروپوزال پایان‌نامه",
    study_type: "cohort",
    student: "علی رضایی",
    supervisors: "دکتر مریم احمدی",
    advisors: "",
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
      memberships: {
        [correctingSenderId]: { status: "member" },
        [skippingSenderId]: { status: "member" },
      },
    });

    const correctingReference = await reachInstructions(correctingSenderId);
    const tooLong = await sendUpdate(
      correctingSenderId,
      { kind: "message", text: words501 },
      "instructions-501-940811",
    );
    expect(tooLong.status).toBe(400);
    expect(tooLong.body).toMatchObject({
      reason: "invalid_answer",
      action: "resume_intake",
      draft: {
        reference: correctingReference,
        step: "instructions",
        version: 9,
        answers: earlierAnswers,
      },
      question: {
        step: "instructions",
        prompt: "توضیحات اضافه خود را وارد کنید",
      },
    });
    expect(tooLong.body.message).toMatch(persian);

    const attachment = await sendUpdate(
      correctingSenderId,
      {
        kind: "message",
        text: "توضیح داخل فایل",
        file_reference: "telegram-file-caption-940811",
      },
      "instructions-file-940811",
    );
    expect(attachment.status).toBe(400);
    expect(attachment.body).toMatchObject({
      reason: "invalid_answer",
      action: "resume_intake",
      draft: {
        reference: correctingReference,
        step: "instructions",
        version: 9,
        answers: earlierAnswers,
      },
    });

    const accepted = await sendUpdate(
      correctingSenderId,
      { kind: "message", text: words500 },
      "instructions-500-940811",
    );
    expect(accepted.status).toBe(200);
    expect(accepted.body).toMatchObject({
      view: "intake",
      draft: {
        reference: correctingReference,
        step: "discount_code",
        version: 10,
        answers: {
          ...earlierAnswers,
          instructions: words500,
        },
      },
      question: {
        step: "discount_code",
        prompt: "کد تخفیف خود را وارد کنید",
        required: false,
      },
    });
    const discountSkipped = await answer(
      correctingSenderId,
      correctingReference,
      "discount_code",
      10,
      null,
      "discount-skip-940811",
    );
    expect(discountSkipped.status).toBe(200);
    expect(discountSkipped.body).toMatchObject({
      view: "intake_completed",
      draft: {
        reference: correctingReference,
        step: "completed",
        version: 11,
        answers: {
          ...earlierAnswers,
          instructions: words500,
          discount_code: "",
        },
      },
    });

    const skippingReference = await reachInstructions(skippingSenderId);
    const attachmentWithCaption = await sendUpdate(
      skippingSenderId,
      {
        kind: "message",
        text: "فایل ضمیمه با توضیح",
        file_reference: "telegram-file-caption-940812",
      },
      "instructions-caption-940812",
    );
    expect(attachmentWithCaption.status).toBe(400);
    expect(attachmentWithCaption.body).toMatchObject({
      reason: "invalid_answer",
      draft: {
        reference: skippingReference,
        step: "instructions",
        version: 9,
        answers: earlierAnswers,
      },
    });
    const skipped = await answer(
      skippingSenderId,
      skippingReference,
      "instructions",
      9,
      null,
      "instructions-skip-940812",
    );
    expect(skipped.status).toBe(200);
    expect(skipped.body).toMatchObject({
      view: "intake",
      draft: {
        reference: skippingReference,
        step: "discount_code",
        version: 10,
        answers: {
          ...earlierAnswers,
          instructions: "",
        },
      },
    });
    const discountSkippedAfterError = await answer(
      skippingSenderId,
      skippingReference,
      "discount_code",
      10,
      null,
      "discount-skip-940812",
    );
    expect(discountSkippedAfterError.status).toBe(200);
    expect(discountSkippedAfterError.body.draft.step).toBe("completed");

    const stored = await client.query(
      `SELECT d.reference,
              (SELECT a.value #>> '{}' FROM orders_intakeanswer a
               WHERE a.draft_id = d.id AND a.field = 'instructions') AS instructions
       FROM orders_intakedraft d
       WHERE d.reference = ANY($1)
       ORDER BY d.reference`,
      [[correctingReference, skippingReference]],
    );
    expect(stored.rows).toEqual(
      expect.arrayContaining([
        { reference: correctingReference, instructions: words500 },
        { reference: skippingReference, instructions: "" },
      ]),
    );
  } finally {
    await client.end();
  }
});
