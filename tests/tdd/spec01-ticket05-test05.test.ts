import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Leaving the channel between pages blocks the next page and rejoining restores browsing the same history", async () => {
  const state = readHarnessState();
  const customerId = "708501";
  const displayName = "مشتری 708501";
  const persian = /[\u0600-\u06FF]/;
  const ownedOrders = Array.from({ length: 12 }, (_, index) => {
    const suffix = String(index + 1).padStart(2, "0");
    return {
      reference: `opaque-order-708501-${suffix}`,
      title: `عنوان سفارش 708501 ${suffix}`,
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

  const sendUpdate = async (body: Record<string, unknown>) => {
    const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${state.botApiToken}`,
        "Content-Type": "application/json",
        "X-Telegram-Sender-Id": customerId,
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

  const occurrences = (text: string, value: string) =>
    text.split(value).length - 1;

  await control("PUT", { memberships: { [customerId]: { status: "member" } } });
  const started = await sendUpdate({ kind: "message", text: "/start" });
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
    const customers = await client.query(
      "SELECT id FROM access_customer WHERE telegram_id = $1",
      [customerId],
    );
    expect(customers.rows).toHaveLength(1);
    const customerPk = customers.rows[0].id;

    const rows = ownedOrders.flatMap((order) => [
      customerPk,
      order.reference,
      order.title,
    ]);
    const placeholders = ownedOrders
      .map(
        (_, index) =>
          `($${index * 3 + 1}, $${index * 3 + 2}, $${index * 3 + 3}, '')`,
      )
      .join(", ");
    await client.query(
      `INSERT INTO orders_order (customer_id, reference, title, researcher_name) VALUES ${placeholders}`,
      rows,
    );

    const firstPage = await sendUpdate({ kind: "message", text: "/subscriptions" });
    expect(firstPage.status).toBe(200);
    expect(firstPage.body).toMatchObject({
      view: "order_history",
      message: expect.stringMatching(persian),
    });
    const pageOneText = JSON.stringify(firstPage.body);
    const next = nextAction(firstPage.body);
    expect(next).toBeDefined();
    expect(next).toMatch(/^view:order_history:.+/);

    await control("PUT", { memberships: { [customerId]: { status: "left" } } });
    const blocked = await sendUpdate({ kind: "callback", text: next! });
    expect(blocked.status).toBe(403);
    expect(blocked.body).toMatchObject({
      reason: "channel_membership_required",
      action: "join_channel_and_check",
      message: expect.stringMatching(persian),
      join_url: state.publicChannelJoinUrl,
      button: { action: "check_membership" },
    });
    const blockedText = JSON.stringify(blocked.body);
    for (const order of ownedOrders) {
      expect(blockedText).not.toContain(order.reference);
      expect(blockedText).not.toContain(order.title);
    }
    for (const hiddenKey of ["orders", "results", "count"]) {
      expect(blocked.body).not.toHaveProperty(hiddenKey);
    }

    await control("PUT", { memberships: { [customerId]: { status: "member" } } });
    const continued = await sendUpdate({ kind: "callback", text: next! });
    expect(continued.status).toBe(200);
    expect(continued.body).toMatchObject({
      view: "order_history",
      message: expect.stringMatching(persian),
    });
    const continuedText = JSON.stringify(continued.body);
    for (const order of ownedOrders) {
      const wasOnFirstPage = pageOneText.includes(order.reference);
      expect(continuedText.includes(order.reference)).toBe(!wasOnFirstPage);
      expect(continuedText.includes(order.title)).toBe(!wasOnFirstPage);
    }

    const pages: Array<Record<string, unknown>> = [];
    let callbackAction: string | undefined;
    let sawLastPage = false;
    for (let pageIndex = 0; pageIndex < 10; pageIndex += 1) {
      const response =
        callbackAction === undefined
          ? await sendUpdate({ kind: "message", text: "/subscriptions" })
          : await sendUpdate({ kind: "callback", text: callbackAction });
      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({
        view: "order_history",
        message: expect.stringMatching(persian),
      });
      pages.push(response.body);
      const following = nextAction(response.body);
      if (following === undefined) {
        sawLastPage = true;
        break;
      }
      callbackAction = following;
    }

    expect(sawLastPage).toBe(true);
    expect(pages.length).toBeGreaterThan(1);
    const allText = pages.map((page) => String(page.message)).join("\n");
    for (const order of ownedOrders) {
      expect(occurrences(allText, order.reference)).toBe(1);
      expect(occurrences(allText, order.title)).toBe(1);
    }
  } finally {
    await client.end();
  }
});
