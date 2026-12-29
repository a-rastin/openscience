import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

/*
 * Contract for the green step.
 *
 * Response contract:
 * - A member's `/start` returns the menu including a `view:order_history` button and
 *   records one getChatMember check for the sender.
 * - After membership changes to `left`, replaying that old menu button as a callback
 *   (`kind: "callback"`, `text: "view:order_history"`) performs a NEW getChatMember
 *   check and returns 403 with:
 *   { reason: "channel_membership_required", action: "join_channel_and_check", ... }
 *   and none of the destination view, buttons, menu internals, sender ID or display name.
 * - The denial payload offers `/paysupport` without exposing protected information.
 *   Canonical expression: a top-level `support_command: "/paysupport"` field; the test
 *   also accepts `/paysupport` appearing in `message` or as any string value in the payload.
 */

test("Old menu button triggers a fresh membership check and denial offers /paysupport without protected details", async () => {
  const state = readHarnessState();
  const senderId = "707041";
  const displayName = "مشتری 707041";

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
      body: JSON.stringify({
        display_name: displayName,
        chat_type: "private",
        ...body,
      }),
    });
    return { status: response.status, body: await response.json() };
  };

  const offersPaySupport = (body: Record<string, unknown>) => {
    if (typeof body.message === "string" && body.message.includes("/paysupport")) {
      return true;
    }
    const visit = (value: unknown): boolean => {
      if (typeof value === "string") return value === "/paysupport";
      if (Array.isArray(value)) return value.some(visit);
      if (value && typeof value === "object") {
        return Object.values(value as Record<string, unknown>).some(visit);
      }
      return false;
    };
    return visit(body);
  };

  await control("PUT", { memberships: { [senderId]: { status: "member" } } });

  const started = await sendUpdate({ kind: "message", text: "/start" });
  expect(started.status).toBe(200);
  expect(started.body).toMatchObject({
    view: "menu",
    message: expect.any(String),
    buttons: expect.any(Array),
  });
  const oldButton = (
    started.body.buttons as Array<{ text: string; action: string }>
  ).find((button) => button.action === "view:order_history");
  expect(oldButton).toBeDefined();
  expect((await control("GET")).calls).toEqual([
    { chatId: state.publicChannelId, userId: senderId },
  ]);

  await control("PUT", { memberships: { [senderId]: { status: "left" } } });
  const denied = await sendUpdate({
    kind: "callback",
    text: oldButton!.action,
  });

  expect(denied.status).toBe(403);
  expect(denied.body).toMatchObject({
    reason: "channel_membership_required",
    action: "join_channel_and_check",
  });
  expect(denied.body).not.toHaveProperty("view");
  expect(denied.body).not.toHaveProperty("buttons");
  expect(denied.body).not.toHaveProperty("order");

  const deniedText = JSON.stringify(denied.body);
  for (const protectedValue of [
    senderId,
    displayName,
    oldButton!.action,
    "order_history",
    oldButton!.text,
    "view:shop",
  ]) {
    expect(deniedText).not.toContain(protectedValue);
  }

  expect((await control("GET")).calls).toEqual([
    { chatId: state.publicChannelId, userId: senderId },
  ]);

  expect(offersPaySupport(denied.body)).toBe(true);
});
