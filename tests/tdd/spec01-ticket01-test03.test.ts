import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));

test("Missing, incorrect and Telegram-only bot credentials return 401 before Customer creation", async () => {
  const state = readHarnessState();
  const incorrectCredential = "incorrect-bot-credential-700012";

  // Stable shared error contract for private authentication failures.
  const cases = [
    {
      senderId: "700011",
      authorization: null,
      reason: "missing_bot_credentials",
      action: "provide_bot_credentials",
    },
    {
      senderId: "700012",
      authorization: `Bearer ${incorrectCredential}`,
      reason: "invalid_bot_credentials",
      action: "provide_valid_bot_credentials",
    },
    {
      senderId: "700013",
      authorization: `Bearer ${state.telegramBotToken}`,
      reason: "invalid_bot_credentials",
      action: "provide_valid_bot_credentials",
    },
  ];

  const results = [];
  for (const requestCase of cases) {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "X-Telegram-Sender-Id": requestCase.senderId,
    };
    if (requestCase.authorization !== null) {
      headers.Authorization = requestCase.authorization;
    }

    const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        kind: "message",
        display_name: `مشتری ${requestCase.senderId}`,
        text: "/start",
      }),
    });
    results.push({
      requestCase,
      status: response.status,
      body: await response.text(),
    });
  }

  for (const result of results) {
    expect(result.status).toBe(401);
    const body = JSON.parse(result.body);
    expect(body).toMatchObject({
      reason: result.requestCase.reason,
      action: result.requestCase.action,
    });
    expect(typeof body.reason).toBe("string");
    expect(typeof body.action).toBe("string");
    expect(body.reason).not.toBe("");
    expect(body.action).not.toBe("");
  }

  const client = new pg.Client({
    host: state.database.host,
    port: state.database.port,
    database: state.database.name,
    user: state.database.user,
    password: state.database.password,
  });
  await client.connect();
  try {
    const result = await client.query(
      "SELECT telegram_id FROM access_customer WHERE telegram_id IN ($1, $2, $3)",
      cases.map((requestCase) => requestCase.senderId),
    );
    expect(result.rows).toHaveLength(0);
  } finally {
    await client.end();
  }

  const forbiddenFragments = [
    state.botApiToken,
    state.telegramBotToken,
    incorrectCredential,
    "Traceback",
    "/home/",
    REPO_ROOT,
  ];

  for (const result of results) {
    for (const fragment of forbiddenFragments) {
      expect(result.body).not.toContain(fragment);
    }
  }

  const log = readFileSync(state.logFile, "utf8");
  for (const fragment of forbiddenFragments) {
    expect(log).not.toContain(fragment);
  }
});
