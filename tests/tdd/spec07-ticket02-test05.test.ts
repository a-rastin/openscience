import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Replaying the original link or opening a replacement link preserves the first inviter, time and counts", async () => {
  const state = readHarnessState();
  const inviterA = "972501";
  const invitedB = "972502";
  const replacementC = "972503";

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
        [replacementC]: { status: "member" },
      },
    });
    for (const sender of [inviterA, invitedB, replacementC]) {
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

    const tokenFor = async (sender: string) => {
      const response = await openView(sender, "invitations");
      expect(response.status).toBe(200);
      return new URL(response.body.link as string).searchParams.get(
        "start",
      ) as string;
    };
    const tokenA = await tokenFor(inviterA);
    const tokenC = await tokenFor(replacementC);

    const firstEntry = await sendUpdate(invitedB, {
      kind: "message",
      text: `/start ${tokenA}`,
    });
    expect(firstEntry.status).toBe(200);
    expect(firstEntry.body).toMatchObject({ view: "menu" });

    const invitationForB = async () => {
      const result = await client.query(
        `SELECT id::int AS id, inviter_id::int AS inviter_id,
                invited_id::int AS invited_id, created_at::text AS created_at
         FROM referrals_invitation WHERE invited_id = $1`,
        [idB],
      );
      return result.rows;
    };
    const statistics = async (sender: string) => {
      const response = await openView(sender, "statistics");
      expect(response.status).toBe(200);
      return response.body;
    };

    const original = await invitationForB();
    expect(original).toEqual([
      {
        id: expect.any(Number),
        inviter_id: idA,
        invited_id: idB,
        created_at: expect.any(String),
      },
    ]);
    const originalStatisticsA = await statistics(inviterA);
    const originalStatisticsB = await statistics(invitedB);
    const originalStatisticsC = await statistics(replacementC);
    expect(originalStatisticsA).toMatchObject({
      invited_customer_count: 1,
      rewards: 0,
    });
    expect(originalStatisticsB).toMatchObject({
      invited_customer_count: 0,
      rewards: 0,
    });
    expect(originalStatisticsC).toMatchObject({
      invited_customer_count: 0,
      rewards: 0,
    });

    await new Promise((resolve) => setTimeout(resolve, 25));
    const replay = await sendUpdate(
      invitedB,
      { kind: "message", text: `/start ${tokenA}` },
      "fresh-replay-key-972502",
    );
    expect(replay.status).toBe(200);
    expect(replay.body).toMatchObject({ view: "menu" });
    expect(await invitationForB()).toEqual(original);

    await new Promise((resolve) => setTimeout(resolve, 25));
    const replacement = await sendUpdate(
      invitedB,
      { kind: "message", text: `/start ${tokenC}` },
      "fresh-replacement-key-972502",
    );
    expect(replacement.status).toBe(200);
    expect(replacement.body).toMatchObject({ view: "menu" });
    expect(await invitationForB()).toEqual(original);

    const afterStatisticsA = await statistics(inviterA);
    const afterStatisticsB = await statistics(invitedB);
    const afterStatisticsC = await statistics(replacementC);
    expect(afterStatisticsA).toEqual(originalStatisticsA);
    expect(afterStatisticsB).toEqual(originalStatisticsB);
    expect(afterStatisticsC).toEqual(originalStatisticsC);

    const invitationCounts = await client.query(
      `SELECT (SELECT count(*)::int FROM referrals_invitation
               WHERE invited_id = $1) AS for_b,
              (SELECT count(*)::int FROM referrals_invitation
               WHERE inviter_id = ANY($2::int[])) AS total_for_inviters`,
      [idB, [idA, idB, (await idFor(replacementC))]],
    );
    expect(invitationCounts.rows).toEqual([{ for_b: 1, total_for_inviters: 1 }]);
  } finally {
    await client.end();
  }
});
