import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Interleaved Orders with equal timestamps paginate owner-scoped history until a last page without next", async () => {
  const state = readHarnessState();
  const customerId = "708101";
  const otherId = "708102";
  const customerDisplayName = "مشتری 708101";
  const otherDisplayName = "مشتری 708102";
  const persian = /[\u0600-\u06FF]/;
  const sharedTimestamp = "2026-01-01T12:00:00+00:00";
  const orderCount = 25;
  const ownedOrders = Array.from({ length: orderCount }, (_, index) => {
    const suffix = String(index + 1).padStart(2, "0");
    return {
      reference: `opaque-order-708101-${suffix}`,
      title: `عنوان سفارش 708101 ${suffix}`,
    };
  });
  const foreignOrders = Array.from({ length: orderCount }, (_, index) => {
    const suffix = String(index + 1).padStart(2, "0");
    return {
      reference: `opaque-order-708102-${suffix}`,
      title: `عنوان سفارش 708102 ${suffix}`,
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

  const nextControl = (
    body: Record<string, unknown>,
  ): { action: string; label: string } | undefined => {
    const buttons = Array.isArray(body.buttons)
      ? (body.buttons as Array<{ text?: string; action?: string }>)
      : [];
    for (const button of buttons) {
      if (typeof button?.action !== "string" || !button.action) continue;
      const text = typeof button.text === "string" ? button.text : "";
      if (
        /next|بعدی/i.test(text) ||
        button.action.startsWith("view:order_history:")
      ) {
        return { action: button.action, label: JSON.stringify(button) };
      }
    }
    for (const key of ["next", "next_cursor", "next_page"]) {
      const value = body[key];
      if (typeof value === "string" && value.length > 0) {
        return {
          action: value.includes(":")
            ? value
            : `view:order_history:${value}`,
          label: `${key}=${value}`,
        };
      }
      if (
        value &&
        typeof value === "object" &&
        typeof (value as { action?: unknown }).action === "string"
      ) {
        return {
          action: (value as { action: string }).action,
          label: `${key}=${JSON.stringify(value)}`,
        };
      }
    }
    return undefined;
  };

  const occurrences = (text: string, value: string) =>
    text.split(value).length - 1;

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

    const rows: Array<[number, string, string, string]> = [];
    for (let index = 0; index < orderCount; index += 1) {
      rows.push([
        ownedCustomer!.id,
        ownedOrders[index].reference,
        ownedOrders[index].title,
        sharedTimestamp,
      ]);
      rows.push([
        foreignCustomer!.id,
        foreignOrders[index].reference,
        foreignOrders[index].title,
        sharedTimestamp,
      ]);
    }
    const placeholders = rows
      .map(
        (_, index) =>
          `($${index * 4 + 1}, $${index * 4 + 2}, $${index * 4 + 3}, '', $${index * 4 + 4})`,
      )
      .join(", ");
    await client.query(
      `INSERT INTO orders_order (customer_id, reference, title, researcher_name, created_at) VALUES ${placeholders}`,
      rows.flat(),
    );

    const timestamps = await client.query(
      "SELECT DISTINCT created_at FROM orders_order WHERE customer_id = ANY($1)",
      [[ownedCustomer!.id, foreignCustomer!.id]],
    );
    expect(timestamps.rows).toHaveLength(1);

    const pages: Array<Record<string, unknown>> = [];
    const nextControls: Array<{ action: string; label: string }> = [];
    let callbackAction: string | undefined;
    let sawLastPage = false;

    for (let pageIndex = 0; pageIndex < 40; pageIndex += 1) {
      const response =
        callbackAction === undefined
          ? await sendUpdate(customerId, customerDisplayName, {
              kind: "message",
              text: "/subscriptions",
            })
          : await sendUpdate(customerId, customerDisplayName, {
              kind: "callback",
              text: callbackAction,
            });
      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({
        view: "order_history",
        message: expect.stringMatching(persian),
      });
      pages.push(response.body);

      const responseText = JSON.stringify(response.body);
      for (const foreignOrder of foreignOrders) {
        expect(responseText).not.toContain(foreignOrder.reference);
        expect(responseText).not.toContain(foreignOrder.title);
      }

      const next = nextControl(response.body);
      if (next === undefined) {
        sawLastPage = true;
        break;
      }
      for (const foreignOrder of foreignOrders) {
        expect(next.label).not.toContain(foreignOrder.reference);
        expect(next.label).not.toContain(foreignOrder.title);
      }
      expect(next.label).not.toContain(customerId);
      expect(next.label).not.toContain(otherId);
      nextControls.push(next);
      callbackAction = next.action;
    }

    expect(sawLastPage).toBe(true);
    expect(pages.length).toBeGreaterThan(1);
    expect(nextControls).toHaveLength(pages.length - 1);

    const allText = pages.map((page) => String(page.message)).join("\n");
    for (const ownedOrder of ownedOrders) {
      expect(occurrences(allText, ownedOrder.reference)).toBe(1);
      expect(occurrences(allText, ownedOrder.title)).toBe(1);
    }

    const lastPage = pages[pages.length - 1];
    expect(nextControl(lastPage)).toBeUndefined();
    for (const paginationKey of [
      "next",
      "next_cursor",
      "next_page",
      "cursor",
      "page",
    ]) {
      expect(lastPage).not.toHaveProperty(paginationKey);
    }
    const lastPageButtons = Array.isArray(lastPage.buttons)
      ? (lastPage.buttons as Array<{ text?: string; action?: string }>)
      : [];
    for (const button of lastPageButtons) {
      expect(JSON.stringify(button)).not.toMatch(/next|page|بعدی/i);
    }
  } finally {
    await client.end();
  }
});
