import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Temporary membership uncertainty returns 503 with retry and confirmed denial returns 403", async () => {
  const state = readHarnessState();
  const acknowledgement = { message: "درخواست شما دریافت شد." };
  const retryPrompt = {
    reason: "membership_check_unavailable",
    action: "retry_membership_check",
    message: "امکان بررسی عضویت کانال وجود ندارد. لطفاً دوباره تلاش کنید.",
    button: {
      text: "بررسی مجدد عضویت",
      action: "check_membership",
    },
  };
  const senderId = "703001";
  const displayName = "مشتری محافظت‌شده 703001";

  const control = async (method: string, body?: unknown) => {
    const response = await fetch(`${state.telegramApiBaseUrl}/__control`, {
      method,
      headers: body === undefined ? undefined : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    expect(response.status).toBe(200);
    return response.json();
  };

  const sendUpdate = async () => {
    const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${state.botApiToken}`,
        "Content-Type": "application/json",
        "X-Telegram-Sender-Id": senderId,
      },
      body: JSON.stringify({
        kind: "callback",
        display_name: displayName,
        text: "old_protected_view",
      }),
    });
    return { status: response.status, body: await response.json() };
  };

  await control("PUT", { memberships: { [senderId]: { status: "member" } } });
  const allowed = await sendUpdate();
  expect(allowed.status).toBe(200);
  expect(allowed.body).toEqual(acknowledgement);
  expect((await control("GET")).calls).toEqual([
    { chatId: state.publicChannelId, userId: senderId },
  ]);

  // A Telegram timeout after an earlier successful check must be rechecked fresh.
  await control("PUT", { memberships: { [senderId]: { mode: "timeout" } } });
  const timedOut = await sendUpdate();
  expect(timedOut.status).toBe(503);
  expect(timedOut.body).toEqual(retryPrompt);
  expect((await control("GET")).calls).toEqual([
    { chatId: state.publicChannelId, userId: senderId },
  ]);

  // A restricted result without a membership flag is inconclusive, not denial.
  await control("PUT", { memberships: { [senderId]: { status: "restricted" } } });
  const inconclusive = await sendUpdate();
  expect(inconclusive.status).toBe(503);
  expect(inconclusive.body).toEqual(retryPrompt);
  const serialized = JSON.stringify(inconclusive.body);
  for (const protectedValue of [
    senderId,
    displayName,
    state.botApiToken,
    state.telegramBotToken,
  ]) {
    expect(serialized).not.toContain(protectedValue);
  }
  expect((await control("GET")).calls).toEqual([
    { chatId: state.publicChannelId, userId: senderId },
  ]);

  // A confirmed restricted nonmember is denied and must trigger another fresh check.
  await control("PUT", {
    memberships: { [senderId]: { status: "restricted", is_member: false } },
  });
  const denied = await sendUpdate();
  expect(denied.status).toBe(403);
  expect(denied.body).toMatchObject({
    reason: "channel_membership_required",
    action: "join_channel_and_check",
    message: "برای استفاده از ربات ابتدا عضو کانال عمومی شوید.",
    join_url: state.publicChannelJoinUrl,
    button: {
      text: "بررسی عضویت",
      action: "check_membership",
    },
  });
  expect((await control("GET")).calls).toEqual([
    { chatId: state.publicChannelId, userId: senderId },
  ]);
});
