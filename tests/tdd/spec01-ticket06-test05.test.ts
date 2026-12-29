import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Reopening Order detail and invoking actions recheck membership and ownership, denying departed members and hiding foreign references behind 404", async () => {
  const state = readHarnessState();
  const ownerId = "709505";
  const ownerDisplayName = "مشتری 709505";
  const foreignId = "709506";
  const foreignDisplayName = "پژوهشگر سفارش 709505";
  const reference = "opaque-order-709505";
  const initialTitle = "عنوان اولیه سفارش 709505";
  const departedEditTitle = "عنوان ویرایش پس از خروج 709505";
  const foreignEditTitle = "عنوان ویرایش بیگانه 709505";
  const persian = /[\u0600-\u06FF]/;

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

  const openDetailFor = (senderId: string, displayName: string) =>
    sendUpdate(senderId, displayName, {
      kind: "callback",
      text: `order:${reference}`,
    });

  const buttonsOf = (body: Record<string, unknown>) =>
    Array.isArray(body.buttons)
      ? (body.buttons as Array<{ text?: string; action?: string }>)
      : [];

  const expectNoOrderDetails = (body: Record<string, unknown>) => {
    const text = JSON.stringify(body);
    expect(text).not.toContain(reference);
    expect(text).not.toContain(initialTitle);
    expect(text).not.toContain(foreignDisplayName);
    expect(text).not.toMatch(/پیش.?پرداخت|تسویه.?حساب|مهلت/);
    expect(body).not.toHaveProperty("order");
    expect(body).not.toHaveProperty("buttons");
    expect(body).not.toHaveProperty("state");
  };

  await control("PUT", {
    memberships: {
      [ownerId]: { status: "member" },
      [foreignId]: { status: "member" },
    },
  });

  const ownerStarted = await sendUpdate(ownerId, ownerDisplayName, {
    kind: "message",
    text: "/start",
  });
  expect(ownerStarted.status).toBe(200);
  const foreignStarted = await sendUpdate(foreignId, foreignDisplayName, {
    kind: "message",
    text: "/start",
  });
  expect(foreignStarted.status).toBe(200);

  const client = new pg.Client({
    host: state.database.host,
    port: state.database.port,
    database: state.database.name,
    user: state.database.user,
    password: state.database.password,
  });
  await client.connect();
  try {
    const owner = await client.query(
      "SELECT id FROM access_customer WHERE telegram_id = $1",
      [ownerId],
    );
    expect(owner.rows).toHaveLength(1);
    await client.query(
      "INSERT INTO orders_order (customer_id, reference, title, researcher_name) VALUES ($1, $2, $3, $4)",
      [owner.rows[0].id, reference, initialTitle, foreignDisplayName],
    );
    await client.query(
      "UPDATE orders_order SET state = $1, offering = $2, version = $3 WHERE reference = $4",
      ["awaiting_review", "thesis_proposal", 1, reference],
    );

    const storedOrder = async () => {
      const result = await client.query(
        "SELECT title, version, state FROM orders_order WHERE reference = $1",
        [reference],
      );
      return result.rows[0];
    };
    const before = await storedOrder();
    expect(before).toEqual({
      title: initialTitle,
      version: 1,
      state: "awaiting_review",
    });

    const ownedDetail = await openDetailFor(ownerId, ownerDisplayName);
    expect(ownedDetail.status).toBe(200);
    expect(ownedDetail.body).toMatchObject({
      view: "order_detail",
      message: expect.stringMatching(persian),
      order: { reference, title: initialTitle, version: 1 },
    });
    const editButton = buttonsOf(ownedDetail.body).find((button) =>
      String(button.action ?? "").startsWith("edit_title:"),
    );
    expect(editButton?.action).toBe(`edit_title:${reference}:1`);

    await control("PUT", {
      memberships: {
        [ownerId]: { status: "left" },
        [foreignId]: { status: "member" },
      },
    });

    const blockedDetail = await openDetailFor(ownerId, ownerDisplayName);
    expect(blockedDetail.status).toBe(403);
    expect(blockedDetail.body).toMatchObject({
      reason: "channel_membership_required",
      action: "join_channel_and_check",
      message: expect.stringMatching(persian),
    });
    expectNoOrderDetails(blockedDetail.body);

    const blockedAction = await sendUpdate(ownerId, ownerDisplayName, {
      kind: "callback",
      text: editButton?.action,
      title: departedEditTitle,
    });
    expect(blockedAction.status).toBe(403);
    expect(blockedAction.body).toMatchObject({
      reason: "channel_membership_required",
      action: "join_channel_and_check",
    });
    expectNoOrderDetails(blockedAction.body);
    expect(await storedOrder()).toEqual(before);

    await control("PUT", {
      memberships: {
        [ownerId]: { status: "member" },
        [foreignId]: { status: "member" },
      },
    });

    const reopened = await openDetailFor(ownerId, ownerDisplayName);
    expect(reopened.status).toBe(200);
    expect(reopened.body).toMatchObject({
      view: "order_detail",
      message: expect.stringMatching(persian),
      order: { reference, title: initialTitle, version: 1 },
    });
    expect(
      buttonsOf(reopened.body).some((button) =>
        String(button.action ?? "").startsWith("edit_title:"),
      ),
    ).toBe(true);

    const foreignDetail = await openDetailFor(foreignId, foreignDisplayName);
    expect(foreignDetail.status).toBe(404);
    expectNoOrderDetails(foreignDetail.body);

    const foreignValidEdit = await sendUpdate(foreignId, foreignDisplayName, {
      kind: "callback",
      text: `edit_title:${reference}:1`,
      title: foreignEditTitle,
    });
    expect(foreignValidEdit.status).toBe(404);
    expectNoOrderDetails(foreignValidEdit.body);
    expect(await storedOrder()).toEqual(before);

    const foreignPayment = await sendUpdate(foreignId, foreignDisplayName, {
      kind: "callback",
      text: `pay:final_payment:${reference}`,
    });
    expect(foreignPayment.status).toBe(404);
    expectNoOrderDetails(foreignPayment.body);
    expect(await storedOrder()).toEqual(before);

    const foreignMissingTitle = await sendUpdate(foreignId, foreignDisplayName, {
      kind: "callback",
      text: `edit_title:${reference}:1`,
    });
    expect(foreignMissingTitle.status).toBe(404);
    expectNoOrderDetails(foreignMissingTitle.body);
    expect(await storedOrder()).toEqual(before);

    const foreignInvalidVersion = await sendUpdate(
      foreignId,
      foreignDisplayName,
      {
        kind: "callback",
        text: `edit_title:${reference}:not-a-version`,
        title: foreignEditTitle,
      },
    );
    expect(foreignInvalidVersion.status).toBe(404);
    expectNoOrderDetails(foreignInvalidVersion.body);
    expect(await storedOrder()).toEqual(before);
  } finally {
    await client.end();
  }
});
