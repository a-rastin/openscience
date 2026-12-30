import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

async function control(path: string, method: string, body?: unknown) {
  const { telegramApiBaseUrl } = readHarnessState();
  const response = await fetch(`${telegramApiBaseUrl}${path}`, {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  expect(response.status).toBe(200);
  return response.json();
}

async function reachDiscountCode(sender: string) {
  const { baseUrl, botApiToken } = readHarnessState();
  let nextId = Number(sender) * 100;
  const send = async (text: string, kind = "callback", answer?: string, id = nextId++) => {
    const response = await fetch(`${baseUrl}/private/v1/updates/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${botApiToken}`,
        "Content-Type": "application/json",
        "X-Telegram-Sender-Id": sender,
        "X-Telegram-Update-Id": String(id),
        "Idempotency-Key": `telegram-update-${id}`,
      },
      body: JSON.stringify({ chat_type: "private", kind, text, answer }),
    });
    return {
      id,
      status: response.status,
      updateStatus: response.headers.get("X-Telegram-Update-Status"),
      body: await response.json(),
    };
  };

  await control("/__control", "PUT", {
    memberships: { [sender]: { status: "member" } },
  });
  const started = await send("intake:start:research_proposal");
  expect(started.status).toBe(200);
  const { reference } = started.body.draft;
  for (const [index, [step, value]] of [
    ["university", "دانشگاه تهران"],
    ["title", "عنوان طرح"],
    ["study_type", "review"],
    ["main_researcher", "مریم احمدی"],
    ["other_researchers"],
    ["instructions", "توضیحات تکمیلی"],
  ].entries()) {
    const answered = await send(`intake:answer:${reference}:${step}:${index + 1}`, "callback", value);
    expect(answered.status).toBe(200);
  }
  return { send, reference };
}

test("an unconfigured Wallet completes the Discount Code update and lets the Customer skip", async () => {
  await control("/__control/restart-server?wallet=unconfigured", "POST");
  try {
    const { send, reference } = await reachDiscountCode("940835");
    const unavailable = await send("ANY-CODE", "message");
    expect(unavailable).toMatchObject({
      status: 409,
      updateStatus: "completed",
      body: {
        reason: "discount_redemption_unavailable",
        action: "resume_intake",
        draft: { reference, step: "discount_code", version: 7 },
      },
    });
    expect(unavailable.body).not.toHaveProperty("redemption");

    const menu = await send("return_to_main_menu");
    expect(menu).toMatchObject({
      status: 200, updateStatus: "completed", body: { view: "menu" },
    });
    const skip = await send(`intake:answer:${reference}:discount_code:7`);
    expect(skip).toMatchObject({
      status: 200,
      updateStatus: "completed",
      body: {
        view: "intake_completed",
        draft: { answers: { instructions: "توضیحات تکمیلی", discount_code: "" } },
      },
    });
  } finally {
    await control("/__control/restart-server", "POST");
  }
});
