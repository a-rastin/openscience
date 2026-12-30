import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("A new Customer sees zero available and zero allocated Wallet credit in Persian with non-withdrawable explanation", async () => {
  const state = readHarnessState();
  const senderId = "950101";
  const displayName = "مشتری 950101";
  const persian = /[\u0600-\u06FF]/;

  const control = async (method: string, body?: unknown) => {
    const response = await fetch(`${state.telegramApiBaseUrl}/__control`, {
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

  await control("PUT", { memberships: { [senderId]: { status: "member" } } });

  for (const update of [
    { kind: "message", text: "/wallet" },
    { kind: "callback", text: "view:wallet" },
  ]) {
    const response = await sendUpdate(update);
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      view: "wallet",
      message: expect.stringMatching(persian),
      balance: { available: 0, allocated: 0 },
    });
    expect(response.body.message).toContain("کیف پول");
    expect(response.body.message).toMatch(/قابل استفاده[^\n]*0/);
    expect(response.body.message).toMatch(/تخصیص[^\n]*0/);
    expect(response.body.message).toContain("اوپن ساینس");
    expect(response.body.message).toMatch(/قابل برداشت نیست/);
  }
});
