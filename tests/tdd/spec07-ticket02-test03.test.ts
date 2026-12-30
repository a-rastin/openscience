import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Invitation link entry keeps the signed-in Customer, attributes the inviter with UTC time and grants no Wallet credit", async () => {
  const state = readHarnessState();
  const inviterA = "972301";
  const invitedB = "972302";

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
        [invitedB]: { status: "member" },
      },
    });
    for (const sender of [inviterA, invitedB]) {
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
    const idB = await idFor(invitedB);

    const invitationsA = await openView(inviterA, "invitations");
    expect(invitationsA.status).toBe(200);
    const tokenA = new URL(invitationsA.body.link as string).searchParams.get(
      "start",
    ) as string;
    const invitationsB = await openView(invitedB, "invitations");
    expect(invitationsB.status).toBe(200);
    const tokenB = new URL(invitationsB.body.link as string).searchParams.get(
      "start",
    ) as string;

    const entered = await sendUpdate(invitedB, {
      kind: "message",
      text: `/start ${tokenA}`,
    });
    expect(entered.status).toBe(200);
    expect(entered.body).toMatchObject({ view: "menu" });

    const row = await client.query(
      `SELECT i.id::int AS id,
              inviter.telegram_id::text AS inviter_telegram_id,
              invited.telegram_id::text AS invited_telegram_id,
              i.created_at,
              now() AS database_now
       FROM referrals_invitation i
       JOIN access_customer inviter ON inviter.id = i.inviter_id
       JOIN access_customer invited ON invited.id = i.invited_id`,
    );
    expect(row.rows).toHaveLength(1);
    expect(row.rows[0]).toMatchObject({
      inviter_telegram_id: inviterA,
      invited_telegram_id: invitedB,
    });
    const createdAt = row.rows[0].created_at as Date;
    const databaseNow = row.rows[0].database_now as Date;
    expect(createdAt).toBeInstanceOf(Date);
    expect(Math.abs(createdAt.getTime() - databaseNow.getTime())).toBeLessThan(
      10_000,
    );

    const stillB = await openView(invitedB, "invitations");
    expect(stillB.status).toBe(200);
    expect(stillB.body.link).toContain(tokenB);
    expect(stillB.body.link).not.toContain(tokenA);

    const statisticsA = await openView(inviterA, "statistics");
    expect(statisticsA.status).toBe(200);
    expect(statisticsA.body).toMatchObject({
      invited_customer_count: 1,
      rewards: 0,
    });

    const walletA = await openView(inviterA, "wallet");
    expect(walletA.status).toBe(200);
    expect(walletA.body.balance).toEqual({ available: 0, allocated: 0 });

    const credits = await client.query(
      `SELECT (SELECT count(*)::int FROM wallet_walletgrant
               WHERE customer_id = ANY($1::int[])) AS grants,
              (SELECT count(*)::int FROM wallet_walletledgerentry
               WHERE customer_id = ANY($1::int[])) AS ledger_entries`,
      [[idA, idB]],
    );
    expect(credits.rows).toEqual([{ grants: 0, ledger_entries: 0 }]);
  } finally {
    await client.end();
  }
});
