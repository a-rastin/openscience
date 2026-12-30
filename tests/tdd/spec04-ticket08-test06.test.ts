import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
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

test("an uncertain Discount Code update completes and reconciliation survives discard", async () => {
  const state = readHarnessState();
  const { send, reference } = await reachDiscountCode("940836");
  await control("/__control/wallet", "PUT", {
    codes: {
      PENDING: {
        responses: [{ status: "uncertain" }, { status: "confirmed", credit: 45 }],
      },
    },
  });

  const submitted = await send("PENDING", "message");
  expect(submitted).toMatchObject({
    status: 409,
    updateStatus: "completed",
    body: {
      reason: "discount_redemption_uncertain",
      action: "resume_intake",
      draft: { reference, step: "discount_code", version: 7 },
    },
  });
  expect(submitted.body).not.toHaveProperty("redemption");
  expect(await send("PENDING", "message", undefined, submitted.id)).toEqual(submitted);
  expect(await send(`intake:discard:${reference}:7`)).toMatchObject({
    status: 200, updateStatus: "completed",
  });
  expect(await send("return_to_main_menu")).toMatchObject({
    status: 200, updateStatus: "completed", body: { view: "menu" },
  });

  const reconcile = () => spawnSync(
    ".venv/bin/python", ["manage.py", "reconcile_intake_discounts"], {
      env: {
        ...process.env,
        SECRET_KEY: state.secretKey,
        BOT_API_TOKEN: state.botApiToken,
        TELEGRAM_BOT_TOKEN: state.telegramBotToken,
        TELEGRAM_BOT_USERNAME: state.telegramBotUsername,
        DB_NAME: state.database.name,
        DB_USER: state.database.user,
        DB_PASSWORD: state.database.password,
        DB_HOST: state.database.host,
        DB_PORT: String(state.database.port),
        WALLET_REDEMPTION_ACTION: "tests.harness.wallet_adapter.TestRedemptionAdapter",
        WALLET_ADAPTER_STATE_FILE: join(dirname(state.logFile), "wallet.json"),
      },
      encoding: "utf8",
    },
  );
  for (let run = 0; run < 2; run++) {
    const result = reconcile();
    expect(result.status, result.stderr).toBe(0);
  }
  const wallet = await control("/__control/wallet", "GET");
  expect(wallet.grants).toBe(1);
  expect(wallet.calls).toEqual([
    expect.objectContaining({ code: "PENDING", telegram_id: "940836" }),
    expect.objectContaining({ code: "PENDING", telegram_id: "940836" }),
  ]);
  expect(wallet.calls[1].idempotency_key).toBe(wallet.calls[0].idempotency_key);
});
