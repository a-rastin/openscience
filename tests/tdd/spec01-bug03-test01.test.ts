import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Every generated Order history callback fits within Telegram's 64-byte limit", async () => {
  const state = readHarnessState();
  const customerId = "813001";
  const otherId = "813002";
  const customerDisplayName = "مشتری 813001";
  const otherDisplayName = "مشتری 813002";
  const ownedOrders = Array.from({ length: 12 }, (_, index) => {
    const suffix = String(index + 1).padStart(2, "0");
    return {
      reference: `opaque-813001-${suffix}`,
      title: `عنوان سفارش 813001 ${suffix}`,
    };
  });
  const foreignOrder = {
    reference: "opaque-813002-01",
    title: "عنوان سفارش 813002 01",
  };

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
  expect(
    (
      await sendUpdate(customerId, customerDisplayName, {
        kind: "message",
        text: "/start",
      })
    ).status,
  ).toBe(200);
  expect(
    (
      await sendUpdate(otherId, otherDisplayName, {
        kind: "message",
        text: "/start",
      })
    ).status,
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
    const customers = await client.query(
      "SELECT id, telegram_id FROM access_customer WHERE telegram_id = ANY($1)",
      [[customerId, otherId]],
    );
    const ownedCustomer = customers.rows.find(
      (row) => String(row.telegram_id) === customerId,
    );
    const foreignCustomer = customers.rows.find(
      (row) => String(row.telegram_id) === otherId,
    );
    expect(ownedCustomer).toBeDefined();
    expect(foreignCustomer).toBeDefined();

    const inserted = [
      ...ownedOrders.map((order) => [
        ownedCustomer!.id,
        order.reference,
        order.title,
      ]),
      [foreignCustomer!.id, foreignOrder.reference, foreignOrder.title],
    ];
    const placeholders = inserted
      .map(
        (_, index) =>
          `($${index * 3 + 1}, $${index * 3 + 2}, $${index * 3 + 3}, '')`,
      )
      .join(", ");
    await client.query(
      `INSERT INTO orders_order (customer_id, reference, title, researcher_name) VALUES ${placeholders}`,
      inserted.flat(),
    );

    let callbackAction: string | undefined;
    const displayedRefs: string[] = [];
    let sawNextControl = false;

    for (let pageIndex = 0; pageIndex < 10; pageIndex += 1) {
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
      expect(response.body).toMatchObject({ view: "order_history" });

      const body = response.body as {
        message: string;
        buttons?: Array<{ text?: string; action?: string }>;
      };
      const pageDisplayed = ownedOrders.filter((order) =>
        body.message.includes(order.reference),
      );
      displayedRefs.push(...pageDisplayed.map((order) => order.reference));

      const buttons = Array.isArray(body.buttons) ? body.buttons : [];
      for (const button of buttons) {
        expect(typeof button.action).toBe("string");
        const byteLength = Buffer.byteLength(button.action!, "utf8");
        expect(
          byteLength >= 1 && byteLength <= 64,
          `callback_data exceeds Telegram's 64-byte limit (${byteLength} bytes): ${button.action}`,
        ).toBe(true);
      }

      const next = buttons.find((button) =>
        button.action?.startsWith("view:order_history:"),
      );
      if (next === undefined) break;
      sawNextControl = true;
      const nextCursor = next.action!;
      expect(nextCursor).not.toContain(customerId);
      expect(nextCursor).not.toContain(otherId);
      for (const order of ownedOrders) {
        expect(nextCursor).not.toContain(order.reference);
      }
      expect(nextCursor).not.toContain(foreignOrder.reference);
      callbackAction = nextCursor;
    }

    expect(sawNextControl).toBe(true);
    expect(displayedRefs.sort()).toEqual(
      ownedOrders.map((order) => order.reference).sort(),
    );
  } finally {
    await client.end();
  }
});
