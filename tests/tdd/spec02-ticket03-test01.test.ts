import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("An attempted title change without a valid last seen version returns 400 and leaves the Order untouched while opening the edit prompt still works", async () => {
  const state = readHarnessState();
  const customerId = "830301";
  const reference = "opaque-order-830301";
  const initialTitle = "عنوان نسخه چهار 830301";
  const attemptedTitle = "عنوان بدون نسخه معتبر 830301";

  const sendUpdate = async (body: Record<string, unknown>, retryKey: string) => {
    const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${state.botApiToken}`,
        "Content-Type": "application/json",
        "X-Telegram-Sender-Id": customerId,
        "Idempotency-Key": retryKey,
      },
      body: JSON.stringify({
        display_name: `مشتری ${customerId}`,
        chat_type: "private",
        ...body,
      }),
    });
    return { status: response.status, body: await response.json() };
  };

  expect(
    (await sendUpdate({ kind: "message", text: "/start" }, "start-830301")).status,
  ).toBe(200);

  const client = new pg.Client({
    host: state.database.host,
    port: state.database.port,
    database: state.database.name,
    user: state.database.user,
    password: state.database.password,
  });
  await client.connect();
  try {
    const customer = await client.query(
      "SELECT id FROM access_customer WHERE telegram_id = $1",
      [customerId],
    );
    expect(customer.rows).toHaveLength(1);
    await client.query(
      "INSERT INTO orders_order (customer_id, reference, title, researcher_name, state, offering, version) VALUES ($1, $2, $3, $4, $5, $6, $7)",
      [
        customer.rows[0].id,
        reference,
        initialTitle,
        "",
        "awaiting_review",
        "thesis_proposal",
        4,
      ],
    );

    const missingVersion = await sendUpdate(
      {
        kind: "callback",
        text: `edit_title:${reference}`,
        title: attemptedTitle,
      },
      "retry-830301-missing-version",
    );
    expect(missingVersion.status).toBe(400);
    expect(missingVersion.body).toEqual({
      reason: "invalid_order_version",
      action: "open_order_detail",
    });

    const zeroVersion = await sendUpdate(
      {
        kind: "callback",
        text: `edit_title:${reference}:0`,
        title: attemptedTitle,
      },
      "retry-830301-zero-version",
    );
    expect(zeroVersion.status).toBe(400);
    expect(zeroVersion.body).toEqual({
      reason: "invalid_order_version",
      action: "open_order_detail",
    });

    const stored = await client.query(
      "SELECT title, version FROM orders_order WHERE reference = $1",
      [reference],
    );
    expect(stored.rows).toEqual([{ title: initialTitle, version: 4 }]);

    const promptOnly = await sendUpdate(
      {
        kind: "callback",
        text: `edit_title:${reference}`,
      },
      "retry-830301-prompt",
    );
    expect(promptOnly.status).toBe(200);
    expect(promptOnly.body).toEqual({ message: "درخواست شما دریافت شد." });
  } finally {
    await client.end();
  }
});
