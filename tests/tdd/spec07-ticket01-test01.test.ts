import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Concurrent first requests and a restart keep one stable configured invitation link per Customer", async () => {
  const state = readHarnessState();
  const persian = /[\u0600-\u06FF]/;
  const customerA = "970101";
  const customerB = "970102";

  const control = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${state.telegramApiBaseUrl}${path}`, {
      method,
      headers:
        body === undefined
          ? undefined
          : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    expect(response.status).toBe(200);
    return response.json();
  };

  const sendUpdate = async (sender: string, body: Record<string, unknown>) => {
    const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${state.botApiToken}`,
        "Content-Type": "application/json",
        "X-Telegram-Sender-Id": sender,
      },
      body: JSON.stringify({
        display_name: `مشتری ${sender}`,
        chat_type: "private",
        ...body,
      }),
    });
    return { status: response.status, body: await response.json() };
  };

  const openView = (sender: string, view: string) =>
    sendUpdate(sender, { kind: "callback", text: `view:${view}` });

  const linkDetails = (body: Record<string, unknown>) => {
    expect(body).toMatchObject({
      view: "invitations",
      message: expect.stringMatching(persian),
      link: expect.any(String),
    });
    const link = body.link as string;
    expect(body.message).toContain(link);
    const url = new URL(link);
    expect(url.protocol).toBe("https:");
    expect(url.hostname).toBe("t.me");
    expect(url.pathname).toBe(`/${state.telegramBotUsername}`);
    const token = url.searchParams.get("start");
    expect(token).toMatch(/^[A-Za-z0-9_-]{16,}$/);
    return { link, token: token as string };
  };

  await control("PUT", "/__control", {
    memberships: {
      [customerA]: { status: "member" },
      [customerB]: { status: "member" },
    },
  });

  for (const sender of [customerA, customerB]) {
    expect(
      (await sendUpdate(sender, { kind: "message", text: "/start" })).status,
    ).toBe(200);
  }

  const concurrent = await Promise.all(
    Array.from({ length: 5 }, () => openView(customerA, "invitations")),
  );
  for (const response of concurrent) {
    expect(response.status).toBe(200);
  }
  const links = concurrent.map((response) => linkDetails(response.body).link);
  expect(new Set(links).size).toBe(1);
  const first = linkDetails(concurrent[0].body);

  const later = await openView(customerA, "invitations");
  expect(later.status).toBe(200);
  expect(linkDetails(later.body)).toEqual(first);

  const other = await openView(customerB, "invitations");
  expect(other.status).toBe(200);
  const otherLink = linkDetails(other.body);
  expect(otherLink.link).not.toBe(first.link);
  expect(otherLink.token).not.toBe(first.token);

  await control("POST", "/__control/restart-server?wallet=test");
  const afterRestart = await openView(customerA, "invitations");
  expect(afterRestart.status).toBe(200);
  expect(linkDetails(afterRestart.body)).toEqual(first);

  const statistics = await openView(customerA, "statistics");
  expect(statistics.status).toBe(200);
  expect(statistics.body).toMatchObject({
    view: "statistics",
    invited_customer_count: 0,
    rewards: 0,
  });
  expect(statistics.body.message).toMatch(persian);
  expect(statistics.body.message).toContain("استار");
});
