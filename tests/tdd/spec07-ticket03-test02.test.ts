import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Two eligible inviters racing for one Customer leave one winner and replay preserves attribution time", async () => {
  const state = readHarnessState();
  const inviterA = "973201";
  const inviterB = "973202";
  const invitedC = "973203";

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

  const sendUpdate = async (
    sender: string,
    body: Record<string, unknown>,
    retryKey?: string,
  ) => {
    const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${state.botApiToken}`,
        "Content-Type": "application/json",
        "X-Telegram-Sender-Id": sender,
        ...(retryKey === undefined ? {} : { "Idempotency-Key": retryKey }),
      },
      body: JSON.stringify({
        display_name: `مشتری ${sender}`,
        chat_type: "private",
        ...body,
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
    const everyone = [inviterA, inviterB, invitedC];
    await control("PUT", {
      memberships: Object.fromEntries(
        everyone.map((sender) => [sender, { status: "member" }]),
      ),
    });
    for (const sender of everyone) {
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
    const idB = await idFor(inviterB);
    const idC = await idFor(invitedC);

    const tokenFor = async (sender: string) => {
      const response = await sendUpdate(sender, {
        kind: "callback",
        text: "view:invitations",
      });
      expect(response.status).toBe(200);
      return new URL(response.body.link as string).searchParams.get(
        "start",
      ) as string;
    };
    const tokenA = await tokenFor(inviterA);
    const tokenB = await tokenFor(inviterB);

    const raced = await Promise.all([
      sendUpdate(
        invitedC,
        { kind: "message", text: `/start ${tokenA}` },
        "ticket03-inviter-a",
      ),
      sendUpdate(
        invitedC,
        { kind: "message", text: `/start ${tokenB}` },
        "ticket03-inviter-b",
      ),
    ]);
    for (const result of raced) {
      expect(result.status).toBe(200);
      expect(result.body).toMatchObject({ view: "menu" });
    }

    const invitationsForC = async () => {
      const result = await client.query(
        `SELECT inviter_id::int AS inviter_id, invited_id::int AS invited_id,
                created_at::text AS created_at
         FROM referrals_invitation WHERE invited_id = $1`,
        [idC],
      );
      return result.rows;
    };
    const original = await invitationsForC();
    expect(original).toEqual([
      {
        inviter_id: expect.any(Number),
        invited_id: idC,
        created_at: expect.any(String),
      },
    ]);
    const winnerId = original[0].inviter_id as number;
    expect([idA, idB]).toContain(winnerId);

    const statisticsFor = async (sender: string) => {
      const response = await sendUpdate(sender, {
        kind: "callback",
        text: "view:statistics",
      });
      expect(response.status).toBe(200);
      return response.body as {
        invited_customer_count: number;
        rewards: number;
      };
    };
    const winner = winnerId === idA ? inviterA : inviterB;
    const loser = winnerId === idA ? inviterB : inviterA;
    expect(await statisticsFor(winner)).toMatchObject({
      invited_customer_count: 1,
      rewards: 0,
    });
    expect(await statisticsFor(loser)).toMatchObject({
      invited_customer_count: 0,
      rewards: 0,
    });
    expect(await statisticsFor(invitedC)).toMatchObject({
      invited_customer_count: 0,
      rewards: 0,
    });

    await new Promise((resolve) => setTimeout(resolve, 25));
    const replays = await Promise.all([
      sendUpdate(
        invitedC,
        { kind: "message", text: `/start ${tokenA}` },
        "ticket03-inviter-a-replay",
      ),
      sendUpdate(
        invitedC,
        { kind: "message", text: `/start ${tokenB}` },
        "ticket03-inviter-b-replay",
      ),
    ]);
    for (const result of replays) {
      expect(result.status).toBe(200);
      expect(result.body).toMatchObject({ view: "menu" });
    }
    expect(await invitationsForC()).toEqual(original);
    expect(await statisticsFor(winner)).toMatchObject({
      invited_customer_count: 1,
      rewards: 0,
    });
    expect(await statisticsFor(loser)).toMatchObject({
      invited_customer_count: 0,
      rewards: 0,
    });

    const paymentRecords = await client.query(
      `SELECT (SELECT count(*)::int FROM payments_paymentreceipt
               WHERE customer_id = $1) AS receipts,
              (SELECT count(*)::int FROM wallet_walletgrant
               WHERE customer_id = ANY($2::int[])) AS grants`,
      [idC, [idA, idB, idC]],
    );
    expect(paymentRecords.rows).toEqual([{ receipts: 0, grants: 0 }]);
  } finally {
    await client.end();
  }
}, 30_000);
