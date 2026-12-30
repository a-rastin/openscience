import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Wallet redemption and its retry leave active intake answers unchanged", async () => {
  const state = readHarnessState();
  const senderId = "95070471";
  const code = "SAVE80";
  const sendUpdate = async (kind: string, text: string, retryKey: string) => {
    const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${state.botApiToken}`,
        "Content-Type": "application/json",
        "X-Telegram-Sender-Id": senderId,
        "Idempotency-Key": retryKey,
      },
      body: JSON.stringify({ chat_type: "private", kind, text }),
    });
    return { status: response.status, body: await response.json() };
  };
  const restart = async (query = "") => {
    const response = await fetch(
      `${state.telegramApiBaseUrl}/__control/restart-server${query}`,
      { method: "POST" },
    );
    expect(response.status).toBe(200);
  };

  const client = new pg.Client({ ...state.database, database: state.database.name });
  await client.connect();
  try {
    await restart("?wallet=production");
    await client.query(
      `INSERT INTO wallet_discountcode
         (code, amount, deadline, version, created_at, updated_at)
       VALUES ($1, 80, NULL, 1, NOW(), NOW())`,
      [code],
    );

    const started = await sendUpdate(
      "callback", "intake:start:research_proposal", "start-95070471",
    );
    expect(started.status).toBe(200);
    const reference = started.body.draft.reference;
    const university = "دانشگاه تهران";
    const titleQuestion = await sendUpdate("message", university, "university-95070471");
    const before = { reference, step: "title", version: 2, answers: { university } };
    expect(titleQuestion.body.draft).toMatchObject(before);

    const wallet = await sendUpdate("message", "/wallet", "open-wallet-95070471");
    expect(wallet.body.buttons).toContainEqual(
      expect.objectContaining({ action: "wallet:redeem" }),
    );
    const prompt = await sendUpdate("callback", "wallet:redeem", "prompt-95070471");
    expect(prompt.body.view).toBe("wallet_redeem");

    const redeemed = await sendUpdate("message", code, "code-95070471");
    const replayed = await sendUpdate("message", code, "code-95070471");
    const resumed = await sendUpdate(
      "callback", `intake:resume:${reference}`, "resume-95070471",
    );
    expect(resumed.body.draft).toMatchObject(before);
    expect(resumed.body.draft.answers).toEqual({ university });
    expect(redeemed).toMatchObject({
      status: 200,
      body: {
        view: "wallet",
        balance: { available: 80, allocated: 0 },
        redemption: { status: "confirmed", code, credit: 80 },
      },
    });
    expect(replayed).toEqual(redeemed);

    const title = "عنوان طرح پژوهشی";
    const continued = await sendUpdate("message", title, "title-95070471");
    expect(continued.body.draft).toMatchObject({
      step: "study_type",
      version: 3,
      answers: { university, title },
    });
  } finally {
    await client.end();
    await restart();
  }
}, 60_000);
