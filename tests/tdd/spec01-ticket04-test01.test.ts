import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Persian menu labels route shop, Order history, Wallet and prices to distinct destinations", async () => {
  const state = readHarnessState();
  const senderId = "707001";
  const displayName = "مشتری 707001";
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

  const sendMessage = async (text: string) => {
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
        text,
        chat_type: "private",
      }),
    });
    return { status: response.status, body: await response.json() };
  };

  await control("PUT", { memberships: { [senderId]: { status: "member" } } });

  const started = await sendMessage("/start");
  expect(started.status).toBe(200);
  expect(started.body).toMatchObject({
    view: "menu",
    message: expect.stringMatching(persian),
    buttons: expect.any(Array),
  });

  const menuButtons = started.body.buttons as Array<{ text: string; action: string }>;
  expect(menuButtons).toEqual(
    expect.arrayContaining([
      { text: "فروشگاه", action: "view:shop" },
      { text: "سفارش\u200cهای من", action: "view:order_history" },
      { text: "کیف پول", action: "view:wallet" },
      { text: "قیمت\u200cها", action: "view:prices" },
    ]),
  );
  for (const button of menuButtons) {
    expect(button.text).toMatch(persian);
    expect(button.action).toMatch(/^view:/);
  }

  const routes = [
    { command: "/purchase", view: "shop", label: "فروشگاه" },
    { command: "/subscriptions", view: "order_history", label: "سفارش\u200cهای من" },
    { command: "/wallet", view: "wallet", label: "کیف پول" },
    { command: "/price", view: "prices", label: "قیمت\u200cها" },
  ];
  const reachedViews = [];
  for (const route of routes) {
    const response = await sendMessage(route.command);
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      view: route.view,
      message: expect.stringContaining(route.label),
    });
    expect(response.body.message).toMatch(persian);
    reachedViews.push(response.body.view);
  }
  expect(new Set(reachedViews).size).toBe(routes.length);

  await control("PUT", { memberships: { [senderId]: { status: "left" } } });
  const denied = await sendMessage("/purchase");
  expect(denied.status).toBe(403);
  expect(denied.body).toMatchObject({
    reason: "channel_membership_required",
    action: "join_channel_and_check",
  });
  expect(denied.body).not.toHaveProperty("view");
  expect(denied.body).not.toHaveProperty("buttons");
});
