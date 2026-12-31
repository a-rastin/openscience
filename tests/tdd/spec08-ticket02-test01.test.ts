import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Editing the title during intake keeps earlier answers and the current step after restart and remains available through Price Offer presentation", async () => {
  const state = readHarnessState();
  const senderId = "980401";
  const displayName = "مشتری 980401";
  const oldTitle = "عنوان پیش از ویرایش 980401";
  const intakeTitle = "عنوان اصلاح‌شده در حین تکمیل 980401";
  const offerTitle = "عنوان پس از پیشنهاد قیمت 980401";

  const control = async (method: string, path: string) => {
    const response = await fetch(
      `${state.telegramApiBaseUrl}${path}`,
      { method },
    );
    expect(response.status).toBe(200);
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
        ...body,
      }),
    });
    return { status: response.status, body: await response.json() };
  };

  const buttonsOf = (body: Record<string, unknown>) =>
    Array.isArray(body.buttons)
      ? (body.buttons as Array<{ text?: string; action?: string }>)
      : [];

  const buttonByText = (body: Record<string, unknown>, label: string) => {
    const button = buttonsOf(body).find((candidate) => candidate.text === label);
    expect(button).toBeDefined();
    return button!;
  };

  const editButtonOf = (body: Record<string, unknown>) => {
    const button = buttonsOf(body).find((candidate) =>
      String(candidate.action ?? "").startsWith("edit_title:"),
    );
    expect(button).toBeDefined();
    return button!;
  };

  const controlResponse = await fetch(`${state.telegramApiBaseUrl}/__control`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ memberships: { [senderId]: { status: "member" } } }),
  });
  expect(controlResponse.status).toBe(200);
  await sendUpdate({ kind: "message", text: "/start" }, "start-980401");

  const started = await sendUpdate(
    { kind: "callback", text: "intake:start:thesis_proposal" },
    "start-intake-980401",
  );
  expect(started.status).toBe(200);
  const reference = started.body.draft.reference as string;

  const university = await sendUpdate(
    { kind: "message", text: "دانشگاه تهران" },
    "university-980401",
  );
  expect(university.status).toBe(200);
  const degreeButton = buttonByText(university.body, "کارشناسی ارشد");
  const degree = await sendUpdate(
    { kind: "callback", text: degreeButton.action },
    "degree-980401",
  );
  expect(degree.status).toBe(200);
  const major = await sendUpdate(
    { kind: "message", text: "مهندسی برق" },
    "major-980401",
  );
  expect(major.status).toBe(200);
  const title = await sendUpdate(
    { kind: "message", text: oldTitle },
    "title-980401",
  );
  expect(title.status).toBe(200);
  const studyTypeButton = buttonByText(title.body, "هم‌گروهی (Cohort)");
  const studyType = await sendUpdate(
    { kind: "callback", text: studyTypeButton.action },
    "study-type-980401",
  );
  expect(studyType.status).toBe(200);
  const student = await sendUpdate(
    { kind: "message", text: "علی رضایی" },
    "student-980401",
  );
  expect(student.status).toBe(200);
  const supervisors = await sendUpdate(
    { kind: "message", text: "دکتر مریم احمدی" },
    "supervisors-980401",
  );
  expect(supervisors.status).toBe(200);
  expect(supervisors.body).toMatchObject({
    view: "intake",
    draft: { step: "advisors" },
    question: { step: "advisors" },
  });

  const detail = await sendUpdate(
    { kind: "callback", text: `order:${reference}` },
    "detail-980401",
  );
  expect(detail.status).toBe(200);
  expect(detail.body.order).toMatchObject({ title: oldTitle, version: 1 });
  const editButton = editButtonOf(detail.body);
  expect(editButton.action).toBe(`edit_title:${reference}:1`);

  const edited = await sendUpdate(
    {
      kind: "callback",
      text: editButton.action,
      title: intakeTitle,
    },
    "edit-title-intake-980401",
  );
  expect(edited.status).toBe(200);
  expect(edited.body.order).toMatchObject({
    reference,
    title: intakeTitle,
    version: 2,
  });

  await control("POST", "/__control/restart-server");

  const resumed = await sendUpdate(
    { kind: "callback", text: `intake:resume:${reference}` },
    "resume-intake-980401",
  );
  expect(resumed.status).toBe(200);
  expect(resumed.body).toMatchObject({
    view: "intake",
    draft: {
      reference,
      step: "advisors",
      answers: {
        university: "دانشگاه تهران",
        degree: "masters",
        major: "مهندسی برق",
        title: intakeTitle,
        study_type: "cohort",
        student: "علی رضایی",
        supervisors: "دکتر مریم احمدی",
      },
    },
    question: { step: "advisors" },
  });

  let current = resumed.body;
  for (const [step, key] of [
    ["advisors", "skip-advisors-980401"],
    ["instructions", "skip-instructions-980401"],
  ] as const) {
    expect(current.draft.step).toBe(step);
    const skipped = await sendUpdate(
      { kind: "callback", text: buttonByText(current, "رد کردن").action },
      key,
    );
    expect(skipped.status).toBe(200);
    current = skipped.body;
  }
  expect(current.draft.step).toBe("discount_code");
  const completed = await sendUpdate(
    { kind: "callback", text: buttonByText(current, "رد کردن").action },
    "skip-discount-980401",
  );
  expect(completed.status).toBe(200);
  expect(completed.body.view).toBe("intake_completed");
  const offerReference = completed.body.price_offer.reference as string;

  const offerDetail = await sendUpdate(
    { kind: "callback", text: `order:${reference}` },
    "detail-offer-980401",
  );
  expect(offerDetail.status).toBe(200);
  expect(offerDetail.body.order).toMatchObject({
    reference,
    title: intakeTitle,
    version: 2,
  });
  const offerEditButton = editButtonOf(offerDetail.body);
  expect(offerEditButton.action).toBe(`edit_title:${reference}:2`);

  const editedAtOffer = await sendUpdate(
    {
      kind: "callback",
      text: offerEditButton.action,
      title: offerTitle,
    },
    "edit-title-offer-980401",
  );
  expect(editedAtOffer.status).toBe(200);
  expect(editedAtOffer.body.order).toMatchObject({
    reference,
    title: offerTitle,
    version: 3,
  });

  const resumedOffer = await sendUpdate(
    { kind: "callback", text: `intake:resume:${reference}` },
    "resume-offer-980401",
  );
  expect(resumedOffer.status).toBe(200);
  expect(resumedOffer.body).toMatchObject({
    view: "price_offer",
    draft: {
      reference,
      step: "completed",
      answers: { title: offerTitle },
    },
    price_offer: {
      reference: offerReference,
      standard: completed.body.price_offer.standard,
      rush: completed.body.price_offer.rush,
    },
  });

  const history = await sendUpdate(
    { kind: "callback", text: "view:order_history" },
    "history-980401",
  );
  expect(history.status).toBe(200);
  expect(history.body.message).toContain(offerTitle);
  expect(history.body.message).toContain("در انتظار انتخاب");
  expect(history.body.message).not.toContain(intakeTitle);
}, 30_000);
