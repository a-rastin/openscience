import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Wallet derives the Customer from the verified sender checks membership and isolates balances", async () => {
  const state = readHarnessState();
  const firstSender = "950501";
  const secondSender = "950502";

  const control = async (method: string, body?: unknown) => {
    const response = await fetch(`${state.telegramApiBaseUrl}/__control`, {
      method,
      headers: body === undefined ? undefined : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    expect(response.status).toBe(200);
    return response.json();
  };

  const openWallet = async (
    senderId: string,
    extra: Record<string, unknown> = {},
  ) => {
    const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${state.botApiToken}`,
        "Content-Type": "application/json",
        "X-Telegram-Sender-Id": senderId,
      },
      body: JSON.stringify({
        kind: "callback",
        display_name: `مشتری ${senderId}`,
        text: "view:wallet",
        chat_type: "private",
        ...extra,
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

  try {
    await control("PUT", {
      memberships: {
        [firstSender]: { status: "member" },
        [secondSender]: { status: "member" },
      },
    });
    expect((await openWallet(firstSender)).status).toBe(200);
    expect((await openWallet(secondSender)).status).toBe(200);

    const customer = await client.query(
      "SELECT id FROM access_customer WHERE telegram_id = $1",
      [firstSender],
    );
    const grant = await client.query(
      `INSERT INTO wallet_walletgrant
         (customer_id, source_reference, amount, offering_scope, created_at)
       VALUES ($1, $2, $3, $4::jsonb, NOW())
       RETURNING id`,
      [
        customer.rows[0].id,
        "discount:PRIVATE100",
        100,
        "[]",
      ],
    );
    await client.query(
      `INSERT INTO wallet_walletledgerentry
         (customer_id, grant_id, amount, created_at)
       VALUES ($1, $2, $3, NOW())`,
      [customer.rows[0].id, grant.rows[0].id, 100],
    );

    const first = await openWallet(firstSender);
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({
      view: "wallet",
      balance: { available: 100, allocated: 0 },
    });

    await control("PUT", {
      memberships: {
        [firstSender]: { status: "left" },
        [secondSender]: { status: "member" },
      },
    });
    const denied = await openWallet(firstSender);
    expect(denied.status).toBe(403);
    expect(denied.body).toMatchObject({
      reason: "channel_membership_required",
      action: "join_channel_and_check",
    });
    expect(JSON.stringify(denied.body)).not.toContain("100");
    const afterDenied = await control("GET");
    expect(afterDenied.calls).toEqual([
      { chatId: state.publicChannelId, userId: firstSender },
    ]);

    await control("PUT", {
      memberships: {
        [firstSender]: { status: "member" },
        [secondSender]: { status: "member" },
      },
    });

    const second = await openWallet(secondSender, {
      customer_id: customer.rows[0].id,
      telegram_id: firstSender,
    });
    expect(second.status).toBe(200);
    expect(second.body).toMatchObject({
      view: "wallet",
      balance: { available: 0, allocated: 0 },
    });
    expect(second.body.message).not.toContain("100");

    const foreignReference = await openWallet(secondSender, {
      text: `view:wallet:${firstSender}`,
    });
    expect(foreignReference.status).toBe(404);
    expect(JSON.stringify(foreignReference.body)).not.toContain("100");
  } finally {
    await client.end();
  }
});
