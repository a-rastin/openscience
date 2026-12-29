import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Personal invitation links use the configured bot username", async () => {
  const state = readHarnessState();
  const senderId = "815001";
  const displayName = "مشتری 815001";
  const configuredUsername = state.telegramBotUsername;
  expect(configuredUsername).toBeTruthy();
  expect(configuredUsername).not.toBe("openscience_bot");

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

  await control("PUT", {
    memberships: { [senderId]: { status: "member" } },
  });

  const started = await sendUpdate({ kind: "message", text: "/start" });
  expect(started.status).toBe(200);

  const invitations = await sendUpdate({
    kind: "callback",
    text: "view:invitations",
  });
  expect(invitations.status).toBe(200);
  const body = invitations.body as {
    view: string;
    message: string;
    link: string;
  };
  expect(body.view).toBe("invitations");
  expect(body.message).toContain(body.link);

  const url = new URL(body.link);
  expect(url.protocol).toBe("https:");
  expect(url.hostname).toBe("t.me");
  expect(url.pathname).toBe(`/${configuredUsername}`);
  expect(body.link).not.toContain("openscience_bot");
});
