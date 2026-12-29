import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Member accesses own Order in private chat while group request returns 403 without details", async () => {
  const state = readHarnessState();
  const acknowledgement = { message: "درخواست شما دریافت شد." };
  const senderId = "706001";
  const displayName = "مشتری 706001";
  const reference = "opaque-order-706001";
  const title = "عنوان سفارش 706001";
  const researcherName = "پژوهشگر سفارش 706001";

  const control = async (method: string, body?: unknown) => {
    const response = await fetch(`${state.telegramApiBaseUrl}/__control`, {
      method,
      headers: body === undefined ? undefined : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    expect(response.status).toBe(200);
    return response.json();
  };

  const sendUpdate = async (body: Record<string, unknown>) => {
    const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${state.botApiToken}`,
        "Content-Type": "application/json",
        "X-Telegram-Sender-Id": senderId,
      },
      body: JSON.stringify({ display_name: displayName, ...body }),
    });
    return { status: response.status, body: await response.json() };
  };

  await control("PUT", { memberships: { [senderId]: { status: "member" } } });
  const started = await sendUpdate({
    kind: "message",
    text: "/start",
    chat_type: "private",
  });
  expect(started.status).toBe(200);
  expect(started.body).toEqual(acknowledgement);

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
      [senderId],
    );
    expect(customer.rows).toHaveLength(1);
    await client.query(
      "INSERT INTO orders_order (customer_id, reference, title, researcher_name) VALUES ($1, $2, $3, $4)",
      [customer.rows[0].id, reference, title, researcherName],
    );

    const groupResponse = await sendUpdate({
      kind: "callback",
      text: reference,
      chat_type: "supergroup",
    });
    expect(groupResponse.status).toBe(403);
    expect(groupResponse.body).toEqual({
      reason: "private_chat_required",
      action: "continue_in_private_chat",
      message: "برای مشاهده سفارش و پرداخت، لطفاً در چت خصوصی ربات پیام دهید.",
    });
    const groupText = JSON.stringify(groupResponse.body);
    for (const protectedValue of [reference, title, researcherName]) {
      expect(groupText).not.toContain(protectedValue);
    }

    const privateResponse = await sendUpdate({
      kind: "callback",
      text: reference,
      chat_type: "private",
    });
    expect(privateResponse.status).toBe(200);
    const privateText = JSON.stringify(privateResponse.body);
    expect(privateText).toContain(title);
    expect(privateText).toContain(researcherName);
  } finally {
    await client.end();
  }
});
