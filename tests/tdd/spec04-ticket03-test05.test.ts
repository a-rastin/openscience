import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Research proposal intake rejects a 256-character main researcher and saves a 255-character correction", async () => {
  const state = readHarnessState();
  const senderId = "940309";
  const membership = await fetch(`${state.telegramApiBaseUrl}/__control`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ memberships: { [senderId]: { status: "member" } } }),
  });
  expect(membership.status).toBe(200);

  let nextUpdateId = Number(senderId) * 100;
  async function send(text: string, kind = "callback", answer?: string) {
    const updateId = nextUpdateId++;
    const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${state.botApiToken}`,
        "Content-Type": "application/json",
        "X-Telegram-Sender-Id": senderId,
        "X-Telegram-Update-Id": String(updateId),
        "Idempotency-Key": `telegram-update-${updateId}`,
      },
      body: JSON.stringify({ chat_type: "private", kind, text, answer }),
    });
    return {
      status: response.status,
      updateStatus: response.headers.get("X-Telegram-Update-Status"),
      body: await response.json(),
    };
  }

  const started = await send("intake:start:research_proposal");
  expect(started.status).toBe(200);
  const { reference } = started.body.draft;
  const answer = `intake:answer:${reference}`;
  const university = "دانشگاه تهران";
  const title = "عنوان طرح";
  expect((await send(`${answer}:university:1`, "callback", university)).status).toBe(200);
  expect((await send(`${answer}:title:2`, "callback", title)).status).toBe(200);
  expect((await send(`${answer}:study_type:3:review`)).status).toBe(200);

  const rejected = await send("س".repeat(256), "message");
  expect(rejected).toMatchObject({
    status: 400,
    updateStatus: "completed",
    body: {
      reason: "invalid_answer",
      draft: {
        reference,
        step: "main_researcher",
        version: 4,
        answers: { university, title, study_type: "review" },
      },
    },
  });
  expect(rejected.body.draft.answers).not.toHaveProperty("main_researcher");

  const mainResearcher = "س".repeat(255);
  const corrected = await send(mainResearcher, "message");
  expect(corrected).toMatchObject({
    status: 200,
    updateStatus: "completed",
    body: {
      draft: {
        reference,
        step: "other_researchers",
        version: 5,
        answers: { main_researcher: mainResearcher },
      },
    },
  });

  const client = new pg.Client({
    host: state.database.host,
    port: state.database.port,
    database: state.database.name,
    user: state.database.user,
    password: state.database.password,
  });
  await client.connect();
  try {
    const order = await client.query(
      "SELECT researcher_name FROM orders_order WHERE reference = $1",
      [reference],
    );
    expect(order.rows).toEqual([{ researcher_name: mainResearcher }]);
  } finally {
    await client.end();
  }
});
