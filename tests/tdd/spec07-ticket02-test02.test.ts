import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Racing reciprocal invitations never create a cycle and accept one direction per pair", async () => {
  const state = readHarnessState();
  const pairs = [
    ["972201", "972202"],
    ["972203", "972204"],
    ["972205", "972206"],
    ["972207", "972208"],
    ["972209", "972210"],
    ["972211", "972212"],
  ];
  const customers = pairs.flat();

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

  try {
    await control("PUT", {
      memberships: Object.fromEntries(
        customers.map((sender) => [sender, { status: "member" }]),
      ),
    });
    for (const sender of customers) {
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

    const tokens = new Map<string, string>();
    const ids = new Map<string, number>();
    for (const sender of customers) {
      tokens.set(sender, await tokenFor(sender));
      ids.set(sender, await idFor(sender));
    }

    const raced = await Promise.all(
      pairs.flatMap(([first, second]) => [
        sendUpdate(first, {
          kind: "message",
          text: `/start ${tokens.get(second)}`,
        }),
        sendUpdate(second, {
          kind: "message",
          text: `/start ${tokens.get(first)}`,
        }),
      ]),
    );
    for (const response of raced) {
      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({ view: "menu" });
    }

    const customerIds = [...ids.values()];
    const invitations = await client.query(
      `SELECT inviter_id::int AS inviter_id, invited_id::int AS invited_id
       FROM referrals_invitation
       WHERE inviter_id = ANY($1::int[]) OR invited_id = ANY($1::int[])
       ORDER BY inviter_id, invited_id`,
      [customerIds],
    );
    expect(invitations.rows).toHaveLength(pairs.length);
    for (const [first, second] of pairs) {
      const firstId = ids.get(first);
      const secondId = ids.get(second);
      const pairRows = invitations.rows.filter(
        (row) =>
          (row.inviter_id === firstId && row.invited_id === secondId) ||
          (row.inviter_id === secondId && row.invited_id === firstId),
      );
      expect(pairRows).toHaveLength(1);
    }
  } finally {
    await client.end();
  }
}, 30_000);
