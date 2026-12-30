import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Concurrent reciprocal invitations serialize on the pair without waiting for unrelated Customers", async () => {
  const state = readHarnessState();
  const unrelated = "973101";
  const first = "973102";
  const second = "973103";
  const inviterP = "973104";
  const invitedQ = "973105";
  const thirdR = "973106";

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

  const client = new pg.Client({
    host: state.database.host,
    port: state.database.port,
    database: state.database.name,
    user: state.database.user,
    password: state.database.password,
  });
  await client.connect();
  const blocker = new pg.Client({
    host: state.database.host,
    port: state.database.port,
    database: state.database.name,
    user: state.database.user,
    password: state.database.password,
  });
  await blocker.connect();

  try {
    const everyone = [unrelated, first, second, inviterP, invitedQ, thirdR];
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
    const unrelatedId = await idFor(unrelated);
    const firstId = await idFor(first);
    const secondId = await idFor(second);
    const pId = await idFor(inviterP);
    const qId = await idFor(invitedQ);
    const rId = await idFor(thirdR);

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
    const tokenFirst = await tokenFor(first);
    const tokenSecond = await tokenFor(second);
    const tokenP = await tokenFor(inviterP);
    const tokenQ = await tokenFor(invitedQ);
    const tokenR = await tokenFor(thirdR);

    await blocker.query("BEGIN");
    await blocker.query(
      "SELECT id FROM access_customer WHERE id = $1 FOR UPDATE",
      [unrelatedId],
    );
    const reciprocalRace = Promise.all([
      sendUpdate(first, { kind: "message", text: `/start ${tokenSecond}` }),
      sendUpdate(second, { kind: "message", text: `/start ${tokenFirst}` }),
    ]);
    const reciprocalCompleted = await Promise.race([
      reciprocalRace.then(() => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 1500)),
    ]);
    await blocker.query("ROLLBACK");
    const reciprocalResults = await reciprocalRace;
    for (const result of reciprocalResults) {
      expect(result.status).toBe(200);
      expect(result.body).toMatchObject({ view: "menu" });
    }
    expect(reciprocalCompleted).toBe(true);

    const reciprocalRows = await client.query(
      `SELECT inviter_id::int AS inviter_id, invited_id::int AS invited_id
       FROM referrals_invitation
       WHERE inviter_id = ANY($1::int[]) OR invited_id = ANY($1::int[])
       ORDER BY inviter_id, invited_id`,
      [[firstId, secondId]],
    );
    expect(reciprocalRows.rows).toHaveLength(1);
    const winner =
      reciprocalRows.rows[0].inviter_id === firstId ? first : second;
    const loser =
      reciprocalRows.rows[0].inviter_id === firstId ? second : first;
    const winnerStatistics = await sendUpdate(winner, {
      kind: "callback",
      text: "view:statistics",
    });
    expect(winnerStatistics.status).toBe(200);
    expect(winnerStatistics.body).toMatchObject({
      invited_customer_count: 1,
      rewards: 0,
    });
    const loserStatistics = await sendUpdate(loser, {
      kind: "callback",
      text: "view:statistics",
    });
    expect(loserStatistics.status).toBe(200);
    expect(loserStatistics.body).toMatchObject({
      invited_customer_count: 0,
      rewards: 0,
    });

    const seeded = await sendUpdate(invitedQ, {
      kind: "message",
      text: `/start ${tokenP}`,
    });
    expect(seeded.status).toBe(200);
    expect(seeded.body).toMatchObject({ view: "menu" });

    const cycleRace = await Promise.all([
      sendUpdate(thirdR, { kind: "message", text: `/start ${tokenQ}` }),
      sendUpdate(inviterP, { kind: "message", text: `/start ${tokenR}` }),
    ]);
    for (const result of cycleRace) {
      expect(result.status).toBe(200);
      expect(result.body).toMatchObject({ view: "menu" });
    }

    const cycleRows = await client.query(
      `SELECT inviter_id::int AS inviter_id, invited_id::int AS invited_id
       FROM referrals_invitation
       WHERE inviter_id = ANY($1::int[]) OR invited_id = ANY($1::int[])
       ORDER BY inviter_id, invited_id`,
      [[pId, qId, rId]],
    );
    const rows = cycleRows.rows;
    expect(rows).toHaveLength(2);
    expect(rows).toContainEqual({ inviter_id: pId, invited_id: qId });
    const hasQtoR = rows.some(
      (row) => row.inviter_id === qId && row.invited_id === rId,
    );
    const hasRtoP = rows.some(
      (row) => row.inviter_id === rId && row.invited_id === pId,
    );
    expect(hasQtoR !== hasRtoP).toBe(true);

    const statisticsFor = async (sender: string) => {
      const response = await sendUpdate(sender, {
        kind: "callback",
        text: "view:statistics",
      });
      expect(response.status).toBe(200);
      return response.body as { invited_customer_count: number };
    };
    expect((await statisticsFor(inviterP)).invited_customer_count).toBe(1);
    expect((await statisticsFor(invitedQ)).invited_customer_count).toBe(
      hasQtoR ? 1 : 0,
    );
    expect((await statisticsFor(thirdR)).invited_customer_count).toBe(
      hasRtoP ? 1 : 0,
    );
  } finally {
    await blocker.end().catch(() => {});
    await client.end();
  }
}, 30_000);
