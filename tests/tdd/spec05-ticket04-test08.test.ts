import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Wallet redemption replays its confirmation and rejects changed text after the prompt clears", async () => {
  const state = readHarnessState();
  const senderId = "95070481";
  const code = "REPLAY80";
  const retryKey = "redeem-95070481";
  const sendUpdate = async (kind: string, text: string, key: string) => {
    const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${state.botApiToken}`,
        "Content-Type": "application/json",
        "X-Telegram-Sender-Id": senderId,
        "Idempotency-Key": key,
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

    const prompt = await sendUpdate("callback", "wallet:redeem", "prompt-95070481");
    expect(prompt.body.view).toBe("wallet_redeem");
    const confirmed = await sendUpdate("message", code, retryKey);
    expect(confirmed).toMatchObject({
      status: 200,
      body: {
        view: "wallet",
        redemption: { status: "confirmed", code, credit: 80 },
      },
    });
    expect(await sendUpdate("message", code, retryKey)).toEqual(confirmed);
    expect(await sendUpdate("message", code, "fresh-95070481")).toMatchObject({
      status: 200,
      body: { message: "درخواست شما دریافت شد." },
    });
    for (const changedText of ["OTHER80", "/OTHER80", "/wallet", ""]) {
      expect(await sendUpdate("message", changedText, retryKey), changedText).toMatchObject({
        status: 409,
        body: { reason: "retry_key_conflict" },
      });
    }
  } finally {
    await client.end();
    await restart();
  }
}, 60_000);
