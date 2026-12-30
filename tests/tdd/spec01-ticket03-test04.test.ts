import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Group payment attempt returns 403 without changing Order records", async () => {
  const state = readHarnessState();
  const senderId = "708001";
  const displayName = "مشتری 708001";
  const reference = "opaque-order-708001";
  const title = "عنوان سفارش 708001";
  const researcherName = "پژوهشگر سفارش 708001";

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

    const groupPayment = await sendUpdate({
      kind: "successful_payment",
      chat_type: "supergroup",
      currency: "XTR",
      total_amount: 425,
      invoice_payload: reference,
      telegram_payment_charge_id: "charge-708001",
    });
    expect(groupPayment.status).toBe(403);
    expect(groupPayment.body).toEqual({
      reason: "private_chat_required",
      action: "continue_in_private_chat",
      message: "برای مشاهده سفارش و پرداخت، لطفاً در چت خصوصی ربات پیام دهید.",
    });
    const responseText = JSON.stringify(groupPayment.body);
    for (const protectedValue of [reference, title, researcherName]) {
      expect(responseText).not.toContain(protectedValue);
    }

    const stored = await client.query(
      "SELECT title, researcher_name FROM orders_order WHERE reference = $1",
      [reference],
    );
    expect(stored.rows).toEqual([{ title, researcher_name: researcherName }]);
  } finally {
    await client.query("DELETE FROM orders_order WHERE reference = $1", [
      reference,
    ]);
    await client.end();
  }
});
