import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Public channel membership gates Customer interactions by getChatMember status", async () => {
  const state = readHarnessState();
  const acknowledgement = { message: "درخواست شما دریافت شد." };
  const allowed = [
    { senderId: "702001", status: "creator" },
    { senderId: "702002", status: "administrator" },
    { senderId: "702003", status: "member" },
    { senderId: "702004", status: "restricted", isMember: true },
  ];
  const denied = [
    { senderId: "702005", status: "restricted", isMember: false },
    { senderId: "702006", status: "left" },
    { senderId: "702007", status: "kicked" },
  ];

  const memberships = Object.fromEntries(
    [...allowed, ...denied].map((requestCase) => [
      requestCase.senderId,
      requestCase.isMember === undefined
        ? { status: requestCase.status }
        : { status: requestCase.status, is_member: requestCase.isMember },
    ]),
  );

  const control = async (method: string, body?: unknown) => {
    const response = await fetch(`${state.telegramApiBaseUrl}/__control`, {
      method,
      headers: body === undefined ? undefined : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    expect(response.status).toBe(200);
    return response.json();
  };

  await control("PUT", { memberships });

  const sendUpdate = async (senderId: string) => {
    const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${state.botApiToken}`,
        "Content-Type": "application/json",
        "X-Telegram-Sender-Id": senderId,
      },
      body: JSON.stringify({
        kind: "message",
        display_name: `مشتری ${senderId}`,
        text: "/start",
      }),
    });
    return { status: response.status, body: await response.json() };
  };

  const allowedResults = [];
  for (const requestCase of allowed) {
    allowedResults.push({ requestCase, ...(await sendUpdate(requestCase.senderId)) });
  }
  const deniedResults = [];
  for (const requestCase of denied) {
    deniedResults.push({ requestCase, ...(await sendUpdate(requestCase.senderId)) });
  }

  for (const result of allowedResults) {
    expect(result.status).toBe(200);
    expect(result.body).toEqual(acknowledgement);
  }

  const telegram = await control("GET");
  expect(telegram.calls).toEqual(
    [...allowed, ...denied].map((requestCase) => ({
      chatId: state.publicChannelId,
      userId: requestCase.senderId,
    })),
  );

  for (const result of deniedResults) {
    expect(result.status).toBe(403);
    expect(result.body).toMatchObject({
      reason: "channel_membership_required",
      action: "join_channel_and_check",
      message: "برای استفاده از ربات ابتدا عضو کانال عمومی شوید.",
      join_url: state.publicChannelJoinUrl,
      button: {
        text: "بررسی عضویت",
        action: "check_membership",
      },
    });
  }
});
