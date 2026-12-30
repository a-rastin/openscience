import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Failed access checks, unknown tokens and self-links create no attribution and leave the Customer eligible", async () => {
  const state = readHarnessState();
  const inviterA = "972401";
  const customerB = "972402";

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

  const enterWith = (sender: string, token: string) =>
    sendUpdate(sender, { kind: "message", text: `/start ${token}` });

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
        [inviterA]: { status: "member" },
        [customerB]: { status: "member" },
      },
    });
    for (const sender of [inviterA, customerB]) {
      expect(
        (await sendUpdate(sender, { kind: "message", text: "/start" })).status,
      ).toBe(200);
    }

    const idFor = async (sender: string) => {
      const result = await client.query(
        "SELECT id::int AS id FROM access_customer WHERE telegram_id = $1",
        [sender],
      );
      return result.rows[0].id as number;
    };
    const idA = await idFor(inviterA);
    const idB = await idFor(customerB);

    const tokenFor = async (sender: string) => {
      const response = await openView(sender, "invitations");
      expect(response.status).toBe(200);
      return new URL(response.body.link as string).searchParams.get(
        "start",
      ) as string;
    };
    const tokenA = await tokenFor(inviterA);
    const tokenB = await tokenFor(customerB);

    const invitationCount = async () => {
      const result = await client.query(
        "SELECT count(*)::int AS count FROM referrals_invitation WHERE invited_id = $1",
        [idB],
      );
      return result.rows[0].count as number;
    };

    await control("PUT", {
      memberships: {
        [inviterA]: { status: "member" },
        [customerB]: { status: "left" },
      },
    });
    const denied = await enterWith(customerB, tokenA);
    expect(denied.status).toBe(403);
    expect(denied.body).toMatchObject({
      reason: "channel_membership_required",
    });
    expect(await invitationCount()).toBe(0);

    await control("PUT", {
      memberships: {
        [inviterA]: { status: "member" },
        [customerB]: { mode: "timeout" },
      },
    });
    const unavailable = await enterWith(customerB, tokenA);
    expect(unavailable.status).toBe(503);
    expect(unavailable.body).toMatchObject({
      reason: "membership_check_unavailable",
    });
    expect(await invitationCount()).toBe(0);

    await control("PUT", {
      memberships: {
        [inviterA]: { status: "member" },
        [customerB]: { status: "member" },
      },
    });
    const unknown = await enterWith(customerB, "unknown-invitation-token");
    expect(unknown.status).toBe(200);
    expect(unknown.body).toMatchObject({ view: "menu" });
    expect(await invitationCount()).toBe(0);

    const selfLink = await enterWith(customerB, tokenB);
    expect(selfLink.status).toBe(200);
    expect(selfLink.body).toMatchObject({ view: "menu" });
    expect(await invitationCount()).toBe(0);

    const valid = await enterWith(customerB, tokenA);
    expect(valid.status).toBe(200);
    expect(valid.body).toMatchObject({ view: "menu" });

    const rows = await client.query(
      `SELECT inviter_id::int AS inviter_id, invited_id::int AS invited_id
       FROM referrals_invitation WHERE invited_id = $1`,
      [idB],
    );
    expect(rows.rows).toEqual([{ inviter_id: idA, invited_id: idB }]);

    const statisticsA = await openView(inviterA, "statistics");
    expect(statisticsA.status).toBe(200);
    expect(statisticsA.body).toMatchObject({
      invited_customer_count: 1,
      rewards: 0,
    });

    const walletGrants = await client.query(
      `SELECT count(*)::int AS count FROM wallet_walletgrant
       WHERE customer_id = ANY($1::int[])`,
      [[idA, idB]],
    );
    expect(walletGrants.rows).toEqual([{ count: 0 }]);
  } finally {
    await client.end();
  }
});
