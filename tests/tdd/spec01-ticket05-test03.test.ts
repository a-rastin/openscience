import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Replaying another Customer's history cursor returns 404 and malformed cursors fail safely", async () => {
  const state = readHarnessState();
  const customerId = "708201";
  const otherId = "708202";
  const customerDisplayName = "مشتری 708201";
  const otherDisplayName = "مشتری 708202";
  const unknownReference = "opaque-order-unknown-708201";
  const ownedOrders = Array.from({ length: 12 }, (_, index) => {
    const suffix = String(index + 1).padStart(2, "0");
    return {
      reference: `opaque-order-708201-${suffix}`,
      title: `عنوان سفارش 708201 ${suffix}`,
    };
  });
  const otherOrders = Array.from({ length: 12 }, (_, index) => {
    const suffix = String(index + 1).padStart(2, "0");
    return {
      reference: `opaque-order-708202-${suffix}`,
      title: `عنوان سفارش 708202 ${suffix}`,
    };
  });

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

  const nextAction = (body: Record<string, unknown>): string | undefined => {
    const buttons = Array.isArray(body.buttons)
      ? (body.buttons as Array<{ action?: unknown }>)
      : [];
    for (const button of buttons) {
      if (
        typeof button?.action === "string" &&
        button.action.startsWith("view:order_history:")
      ) {
        return button.action;
      }
    }
    for (const key of ["next", "next_cursor", "next_page"]) {
      const value = body[key];
      if (typeof value === "string" && value.length > 0) {
        return value.startsWith("view:order_history:")
          ? value
          : `view:order_history:${value}`;
      }
    }
    return undefined;
  };

  const expectSafeNotFound = (
    response: { status: number; body: Record<string, unknown> },
  ) => {
    expect(response.status).toBe(404);
    expect(response.body).toEqual({
      reason: expect.any(String),
      action: expect.any(String),
    });
    const responseText = JSON.stringify(response.body);
    for (const order of [...ownedOrders, ...otherOrders]) {
      expect(responseText).not.toContain(order.reference);
      expect(responseText).not.toContain(order.title);
    }
    expect(response.body).not.toHaveProperty("orders");
    expect(response.body).not.toHaveProperty("results");
    expect(response.body).not.toHaveProperty("count");
  };

  await control("PUT", {
    memberships: {
      [customerId]: { status: "member" },
      [otherId]: { status: "member" },
    },
  });

  const customerStarted = await sendUpdate(customerId, customerDisplayName, {
    kind: "message",
    text: "/start",
  });
  expect(customerStarted.status).toBe(200);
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
    const customers = await client.query(
      "SELECT id, telegram_id FROM access_customer WHERE telegram_id = ANY($1)",
      [[customerId, otherId]],
    );
    expect(customers.rows).toHaveLength(2);
    const ownedCustomer = customers.rows.find(
      (row) => String(row.telegram_id) === customerId,
    );
    const foreignCustomer = customers.rows.find(
      (row) => String(row.telegram_id) === otherId,
    );
    expect(ownedCustomer).toBeDefined();
    expect(foreignCustomer).toBeDefined();

    const rows = [...ownedOrders, ...otherOrders].flatMap((order, index) => [
      index < ownedOrders.length ? ownedCustomer!.id : foreignCustomer!.id,
      order.reference,
      order.title,
    ]);
    const placeholders = [...ownedOrders, ...otherOrders]
      .map((_, index) => `($${index * 3 + 1}, $${index * 3 + 2}, $${index * 3 + 3}, '')`)
      .join(", ");
    await client.query(
      `INSERT INTO orders_order (customer_id, reference, title, researcher_name) VALUES ${placeholders}`,
      rows,
    );

    const firstPage = await sendUpdate(customerId, customerDisplayName, {
      kind: "message",
      text: "/subscriptions",
    });
    expect(firstPage.status).toBe(200);
    const cursorAction = nextAction(firstPage.body);
    expect(cursorAction).toBeDefined();
    expect(cursorAction).toMatch(/^view:order_history:.+/);

    const unknown = await sendUpdate(otherId, otherDisplayName, {
      kind: "callback",
      text: unknownReference,
    });
    expectSafeNotFound(unknown);

    const replayed = await sendUpdate(otherId, otherDisplayName, {
      kind: "callback",
      text: cursorAction!,
    });
    expectSafeNotFound(replayed);
    expect(replayed.body).toEqual(unknown.body);

    const cursor = cursorAction!.slice("view:order_history:".length);
    const tampered = `${cursor.slice(0, -1)}${cursor.endsWith("a") ? "b" : "a"}`;
    const malformedActions = [
      `view:order_history:${tampered}`,
      "view:order_history:not-a-valid-cursor",
      "view:order_history:",
    ];

    for (const action of malformedActions) {
      const response = await sendUpdate(customerId, customerDisplayName, {
        kind: "callback",
        text: action,
      });
      expect([400, 404]).toContain(response.status);
      expect(response.body).toEqual({
        reason: expect.any(String),
        action: expect.any(String),
      });
      const responseText = JSON.stringify(response.body);
      for (const order of [...ownedOrders, ...otherOrders]) {
        expect(responseText).not.toContain(order.reference);
        expect(responseText).not.toContain(order.title);
      }
      expect(response.body).not.toHaveProperty("orders");
      expect(response.body).not.toHaveProperty("results");
      expect(response.body).not.toHaveProperty("count");
    }
  } finally {
    await client.end();
  }
});
