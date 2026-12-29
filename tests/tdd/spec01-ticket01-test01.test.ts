import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("authenticated private update resolves a Customer and returns a Persian acknowledgement", async () => {
  const state = readHarnessState();
  const senderId = "700001";
  const displayName = "مریم رضایی";

  const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${state.botApiToken}`,
      "Content-Type": "application/json",
      "X-Telegram-Sender-Id": senderId,
    },
    body: JSON.stringify({
      kind: "message",
      display_name: displayName,
      text: "/start",
    }),
  });

  expect(response.status).toBe(200);
  const body = await response.text();
  expect(JSON.parse(body)).toEqual({ message: "درخواست شما دریافت شد." });
  expect(body).not.toContain(senderId);
  expect(body).not.toContain(displayName);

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
      "SELECT telegram_id, display_name FROM access_customer WHERE telegram_id = $1",
      [senderId],
    );
    expect(result.rows).toHaveLength(1);
    expect(String(result.rows[0].telegram_id)).toBe(senderId);
    expect(result.rows[0].display_name).toBe(displayName);
  } finally {
    await client.end();
  }
});
