import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Customer with no Orders sees a Persian empty state without pagination controls even when another Customer has Orders", async () => {
  const state = readHarnessState();
  const customerId = "708001";
  const otherId = "708002";
  const customerDisplayName = "مشتری 708001";
  const otherDisplayName = "مشتری 708002";
  const foreignReference = "opaque-order-708002";
  const foreignTitle = "عنوان سفارش 708002";
  const persian = /[\u0600-\u06FF]/;
  const emptyState = /(ندارید|خالی|وجود ندارد|ثبت نشده|سفارشی)/;

  const control = async (method: string, body?: unknown) => {
    const response = await fetch(`${state.telegramApiBaseUrl}/__control`, {
      method,
      headers: body === undefined ? undefined : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    expect(response.status).toBe(200);
    return response.json();
  };

  const sendUpdate = async (
    senderId: string,
    displayName: string,
    body: Record<string, unknown>,
  ) => {
    const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${state.botApiToken}`,
        "Content-Type": "application/json",
        "X-Telegram-Sender-Id": senderId,
      },
      body: JSON.stringify({
        display_name: displayName,
        chat_type: "private",
        ...body,
      }),
    });
    return { status: response.status, body: await response.json() };
  };

  await control("PUT", {
    memberships: {
      [customerId]: { status: "member" },
      [otherId]: { status: "member" },
    },
  });

  const started = await sendUpdate(customerId, customerDisplayName, {
    kind: "message",
    text: "/start",
  });
  expect(started.status).toBe(200);

  const otherStarted = await sendUpdate(otherId, otherDisplayName, {
    kind: "message",
    text: "/start",
  });
  expect(otherStarted.status).toBe(200);

  const client = new pg.Client({
    host: state.database.host,
    port: state.database.port,
    database: state.database.name,
    user: state.database.user,
    password: state.database.password,
  });
  await client.connect();
  try {
    const other = await client.query(
      "SELECT id FROM access_customer WHERE telegram_id = $1",
      [otherId],
    );
    expect(other.rows).toHaveLength(1);
    await client.query(
      "INSERT INTO orders_order (customer_id, reference, title, researcher_name) VALUES ($1, $2, $3, $4)",
      [other.rows[0].id, foreignReference, foreignTitle, ""],
    );

    const responses = [
      await sendUpdate(customerId, customerDisplayName, {
        kind: "message",
        text: "/subscriptions",
      }),
      await sendUpdate(customerId, customerDisplayName, {
        kind: "callback",
        text: "view:order_history",
      }),
    ];

    for (const response of responses) {
      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({
        view: "order_history",
        message: expect.stringMatching(persian),
      });
      expect(response.body.message).toMatch(emptyState);

      for (const paginationKey of [
        "next",
        "next_cursor",
        "next_page",
        "previous",
        "previous_cursor",
        "cursor",
        "page",
      ]) {
        expect(response.body).not.toHaveProperty(paginationKey);
      }
      const buttons = Array.isArray(response.body.buttons)
        ? (response.body.buttons as Array<{ text?: string; action?: string }>)
        : [];
      for (const button of buttons) {
        expect(JSON.stringify(button)).not.toMatch(
          /next|previous|page|بعدی|قبلی/i,
        );
      }

      const responseText = JSON.stringify(response.body);
      expect(responseText).not.toContain(foreignReference);
      expect(responseText).not.toContain(foreignTitle);
    }
  } finally {
    await client.end();
  }
});
