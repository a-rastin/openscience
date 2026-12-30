import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Invitation attribution rejects reciprocal and transitive invitation cycles while preserving accepted invitations", async () => {
  const state = readHarnessState();
  const customerA = "972101";
  const customerB = "972102";
  const customerC = "972103";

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
        [customerA]: { status: "member" },
        [customerB]: { status: "member" },
        [customerC]: { status: "member" },
      },
    });
    for (const sender of [customerA, customerB, customerC]) {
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

    const tokenFor = async (sender: string) => {
      const response = await openView(sender, "invitations");
      expect(response.status).toBe(200);
      return new URL(response.body.link as string).searchParams.get(
        "start",
      ) as string;
    };
    const tokenA = await tokenFor(customerA);
    const tokenB = await tokenFor(customerB);
    const tokenC = await tokenFor(customerC);

    const enterWith = (sender: string, token: string, retryKey?: string) =>
      sendUpdate(sender, { kind: "message", text: `/start ${token}` }, retryKey);

    const accepted = await enterWith(customerB, tokenA);
    expect(accepted.status).toBe(200);
    expect(accepted.body).toMatchObject({ view: "menu" });

    const reciprocal = await enterWith(customerA, tokenB, "cycle-retry-972101");
    expect(reciprocal.status).toBe(200);
    expect(reciprocal.body).toMatchObject({ view: "menu" });

    const transitive = await enterWith(customerC, tokenB);
    expect(transitive.status).toBe(200);
    expect(transitive.body).toMatchObject({ view: "menu" });

    const closing = await enterWith(customerA, tokenC, "cycle-retry-972102");
    expect(closing.status).toBe(200);
    expect(closing.body).toMatchObject({ view: "menu" });

    const invitations = await client.query(
      `SELECT inviter_id::int AS inviter_id, invited_id::int AS invited_id
       FROM referrals_invitation
       WHERE inviter_id = ANY($1::int[]) OR invited_id = ANY($1::int[])
       ORDER BY inviter_id, invited_id`,
      [[idA, idB, idC]],
    );
    expect(invitations.rows).toEqual([
      { inviter_id: idA, invited_id: idB },
      { inviter_id: idB, invited_id: idC },
    ]);

    const statisticsA = await openView(customerA, "statistics");
    expect(statisticsA.status).toBe(200);
    expect(statisticsA.body).toMatchObject({
      invited_customer_count: 1,
      rewards: 0,
    });
    const statisticsB = await openView(customerB, "statistics");
    expect(statisticsB.status).toBe(200);
    expect(statisticsB.body).toMatchObject({
      invited_customer_count: 1,
      rewards: 0,
    });
    const statisticsC = await openView(customerC, "statistics");
    expect(statisticsC.status).toBe(200);
    expect(statisticsC.body).toMatchObject({
      invited_customer_count: 0,
      rewards: 0,
    });
  } finally {
    await client.end();
  }
});
