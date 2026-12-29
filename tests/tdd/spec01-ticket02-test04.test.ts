import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Departed Customer cannot reopen an old protected button, rejoining restores access, and payment evidence continues", async () => {
  const state = readHarnessState();
  const acknowledgement = { message: "درخواست شما دریافت شد." };
  const senderId = "704001";
  const displayName = "مشتری 704001";
  const oldButton = "protected_view:old_button";

  const control = async (method: string, body?: unknown) => {
    const response = await fetch(`${state.telegramApiBaseUrl}/__control`, {
      method,
      headers: body === undefined ? undefined : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    expect(response.status).toBe(200);
    return response.json();
  };

  const sendCallback = async (data: string, displayNameValue = displayName) => {
    const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${state.botApiToken}`,
        "Content-Type": "application/json",
        "X-Telegram-Sender-Id": senderId,
      },
      body: JSON.stringify({
        kind: "callback",
        display_name: displayNameValue,
        text: data,
      }),
    });
    return { status: response.status, body: await response.json() };
  };

  const client = new pg.Client({
    host: state.database.host,
    port: state.database.port,
    database: state.database.name,
    user: state.database.user,
    password: state.database.password,
  });
  await client.connect();
  const readCustomer = async () => {
    const result = await client.query(
      "SELECT id, telegram_id, display_name, created_at FROM access_customer WHERE telegram_id = $1",
      [senderId],
    );
    expect(result.rows).toHaveLength(1);
    return result.rows[0];
  };

  try {
    await control("PUT", { memberships: { [senderId]: { status: "member" } } });
    const initial = await sendCallback("protected_view");
    expect(initial.status).toBe(200);
    expect(initial.body).toEqual(acknowledgement);
    const beforeDeparture = await readCustomer();
    expect(String(beforeDeparture.telegram_id)).toBe(senderId);
    expect(beforeDeparture.display_name).toBe(displayName);

    await control("PUT", { memberships: { [senderId]: { status: "left" } } });
    const denied = await sendCallback(oldButton, "نام جعلی 704001");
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
    const deniedText = JSON.stringify(denied.body);
    for (const protectedValue of [acknowledgement.message, senderId, displayName, oldButton]) {
      expect(deniedText).not.toContain(protectedValue);
    }
    expect((await control("GET")).calls).toEqual([
      { chatId: state.publicChannelId, userId: senderId },
    ]);
    expect(await readCustomer()).toEqual(beforeDeparture);

    // Incoming payment evidence for a departed Customer is matched independently of access.
    const paymentEvidenceResponse = await fetch(`${state.baseUrl}/private/v1/updates/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${state.botApiToken}`,
        "Content-Type": "application/json",
        "X-Telegram-Sender-Id": senderId,
      },
      body: JSON.stringify({
        kind: "successful_payment",
        display_name: displayName,
        currency: "XTR",
        total_amount: 425,
        invoice_payload: "deposit-order-704001",
        telegram_payment_charge_id: "charge-704001",
      }),
    });
    expect(paymentEvidenceResponse.status).toBe(200);
    expect(await paymentEvidenceResponse.json()).toEqual(acknowledgement);
    expect(await readCustomer()).toEqual(beforeDeparture);

    await control("PUT", { memberships: { [senderId]: { status: "member" } } });
    const restored = await sendCallback("check_membership");
    expect(restored.status).toBe(200);
    expect(restored.body).toEqual(acknowledgement);
    expect((await control("GET")).calls.at(-1)).toEqual({
      chatId: state.publicChannelId,
      userId: senderId,
    });
    expect(await readCustomer()).toEqual(beforeDeparture);

    const allCustomers = await client.query(
      "SELECT COUNT(*)::int AS count FROM access_customer WHERE telegram_id = $1",
      [senderId],
    );
    expect(allCustomers.rows[0].count).toBe(1);
  } finally {
    await client.end();
  }
});
