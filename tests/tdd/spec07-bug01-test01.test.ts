import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Concurrent disjoint invitation races leave exactly one new invitation and no cycle", async () => {
  const state = readHarnessState();
  const customerA = "975101";
  const customerB = "975102";
  const customerC = "975103";
  const customerD = "975104";
  const everyone = [customerA, customerB, customerC, customerD];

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

  const connect = async () => {
    const client = new pg.Client({
      host: state.database.host,
      port: state.database.port,
      database: state.database.name,
      user: state.database.user,
      password: state.database.password,
    });
    await client.connect();
    return client;
  };
  const client = await connect();
  const blocker = await connect();

  try {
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
    const idA = await idFor(customerA);
    const idB = await idFor(customerB);
    const idC = await idFor(customerC);
    const idD = await idFor(customerD);
    const ids = [idA, idB, idC, idD];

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
    const tokenA = await tokenFor(customerA);
    const tokenB = await tokenFor(customerB);
    const tokenC = await tokenFor(customerC);
    const tokenD = await tokenFor(customerD);

    for (const [sender, token] of [
      [customerB, tokenA],
      [customerD, tokenC],
    ]) {
      const seeded = await sendUpdate(sender, {
        kind: "message",
        text: `/start ${token}`,
      });
      expect(seeded.status).toBe(200);
      expect(seeded.body).toMatchObject({ view: "menu" });
    }

    const invitationsAmong = async () =>
      (
        await client.query(
          `SELECT inviter_id::int AS inviter_id, invited_id::int AS invited_id
           FROM referrals_invitation
           WHERE inviter_id = ANY($1::int[]) OR invited_id = ANY($1::int[])
           ORDER BY inviter_id, invited_id`,
          [ids],
        )
      ).rows;

    expect(await invitationsAmong()).toEqual([
      { inviter_id: idA, invited_id: idB },
      { inviter_id: idC, invited_id: idD },
    ]);

    await client.query(`
      CREATE OR REPLACE FUNCTION spec07_bug01_block_invitation_insert()
      RETURNS trigger AS $$
      BEGIN
        PERFORM pg_advisory_xact_lock(975101001);
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql
    `);
    await client.query(
      "DROP TRIGGER IF EXISTS spec07_bug01_block_invitation ON referrals_invitation",
    );
    await client.query(`
      CREATE TRIGGER spec07_bug01_block_invitation
      BEFORE INSERT ON referrals_invitation
      FOR EACH ROW EXECUTE FUNCTION spec07_bug01_block_invitation_insert()
    `);

    await blocker.query("BEGIN");
    await blocker.query("SELECT pg_advisory_xact_lock(975101001)");

    const race = Promise.all([
      sendUpdate(customerC, { kind: "message", text: `/start ${tokenB}` }),
      sendUpdate(customerA, { kind: "message", text: `/start ${tokenD}` }),
    ]);

    let waitingCount = 0;
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const waiting = await client.query(
        "SELECT count(*)::int AS count FROM pg_locks WHERE locktype = 'advisory' AND NOT granted",
      );
      waitingCount = waiting.rows[0].count as number;
      if (waitingCount >= 2) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(waitingCount).toBeGreaterThanOrEqual(2);

    await blocker.query("ROLLBACK");

    const results = await race;
    for (const result of results) {
      expect(result.status).toBe(200);
      expect(result.body).toMatchObject({ view: "menu" });
    }

    const rows = await invitationsAmong();
    expect(rows).toHaveLength(3);
    expect(rows).toContainEqual({ inviter_id: idA, invited_id: idB });
    expect(rows).toContainEqual({ inviter_id: idC, invited_id: idD });
    const hasBtoC = rows.some(
      (row) => row.inviter_id === idB && row.invited_id === idC,
    );
    const hasDtoA = rows.some(
      (row) => row.inviter_id === idD && row.invited_id === idA,
    );
    expect(hasBtoC !== hasDtoA).toBe(true);
  } finally {
    await blocker.query("ROLLBACK").catch(() => {});
    await blocker.end().catch(() => {});
    await client
      .query(
        "DROP TRIGGER IF EXISTS spec07_bug01_block_invitation ON referrals_invitation",
      )
      .catch(() => {});
    await client
      .query("DROP FUNCTION IF EXISTS spec07_bug01_block_invitation_insert()")
      .catch(() => {});
    await client.end();
  }
}, 30_000);
