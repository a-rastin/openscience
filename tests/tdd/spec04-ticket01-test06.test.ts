import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Persian shop starts intake and a plain Persian message saves the university answer", async () => {
  const state = readHarnessState();
  const senderId = "940407";
  const displayName = "مشتری 940407";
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
        ...body,
      }),
    });
    return { status: response.status, body: await response.json() };
  };

  await control("PUT", {
    memberships: { [senderId]: { status: "member" } },
  });
  await sendUpdate(
    { kind: "message", text: "/start" },
    "start-940407",
  );

  const shop = await sendUpdate(
    { kind: "callback", text: "view:shop" },
    "shop-940407",
  );
  expect(shop.status).toBe(200);
  expect(shop.body).toMatchObject({
    view: "shop",
    message: expect.stringContaining("فروشگاه"),
  });
  expect(shop.body.message).toMatch(persian);
  const buttons = shop.body.buttons as Array<{
    text: string;
    action: string;
  }>;
  expect(buttons).toEqual(
    expect.arrayContaining([
      {
        text: "نگارش پروپوزال پایان‌نامه",
        action: "intake:start:thesis_proposal",
      },
      {
        text: "نگارش پروپوزال طرح تحقیقاتی",
        action: "intake:start:research_proposal",
      },
      {
        text: "ویرایش پروپوزال نوشته شده",
        action: "intake:start:proposal_editing",
      },
      {
        text: "نگارش پایان‌نامه",
        action: "intake:start:thesis",
      },
      {
        text: "ویرایش پایان‌نامه نوشته شده",
        action: "intake:start:thesis_editing",
      },
      {
        text: "نگارش مقاله بر اساس پایان‌نامه یا طرح تحقیقاتی",
        action: "intake:start:paper",
      },
    ]),
  );
  expect(buttons).toHaveLength(6);
  expect(buttons.every((button) => persian.test(button.text))).toBe(true);

  const thesisButton = buttons.find(
    (button) => button.action === "intake:start:thesis_proposal",
  )!;
  const started = await sendUpdate(
    { kind: "callback", text: thesisButton.action },
    "start-from-shop-940407",
  );
  expect(started.status).toBe(200);
  expect(started.body.question).toMatchObject({
    step: "university",
    prompt: "نام دانشگاه محل تحصیل خود را وارد کنید",
  });

  const replied = await sendUpdate(
    { kind: "message", text: "دانشگاه صنعتی شریف" },
    "message-university-940407",
  );
  expect(replied.status).toBe(200);
  expect(replied.body).toMatchObject({
    view: "intake",
    draft: {
      step: "degree",
      version: 2,
      answers: { university: "دانشگاه صنعتی شریف" },
    },
    question: {
      step: "degree",
      kind: "choice",
      prompt: "مقطع تحصیلی خود را انتخاب کنید",
    },
  });
  const degreeButtons = replied.body.buttons as Array<{
    text: string;
    action: string;
  }>;
  expect(degreeButtons.map((button) => button.text)).toEqual(
    expect.arrayContaining([
      "دکتری فوق تخصصی بالینی",
      "دکتری تخصصی بالینی",
      "دکتری حرفه‌ای",
      "PhD",
      "کارشناسی ارشد",
      "انصراف از فرم",
    ]),
  );
  expect(
    degreeButtons
      .filter((button) => button.text !== "PhD")
      .every((button) => persian.test(button.text)),
  ).toBe(true);
});
