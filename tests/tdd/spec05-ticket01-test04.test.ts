import pg from "pg";
import { expect, test } from "vitest";
import { readHarnessState } from "../harness/state";

test("Wallet shows 60 available and 40 allocated from credited and reserved fixture after a restart", async () => {
  const state = readHarnessState();
  const senderId = "950401";
  const displayName = "مشتری 950401";

  const control = async (path: string, method: string, body?: unknown) => {
    const response = await fetch(`${state.telegramApiBaseUrl}${path}`, {
      method,
      headers: body === undefined ? undefined : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    expect(response.status).toBe(200);
    return response.json();
  };

  const openWallet = async () => {
    const response = await fetch(`${state.baseUrl}/private/v1/updates/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${state.botApiToken}`,
        "Content-Type": "application/json",
        "X-Telegram-Sender-Id": senderId,
      },
      body: JSON.stringify({
        kind: "message",
        display_name: displayName,
        text: "/wallet",
        chat_type: "private",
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
    await control("/__control", "PUT", {
      memberships: { [senderId]: { status: "member" } },
    });
    expect((await openWallet()).status).toBe(200);

    const customer = await client.query(
      "SELECT id FROM access_customer WHERE telegram_id = $1",
      [senderId],
    );
    expect(customer.rows).toHaveLength(1);
    const grant = await client.query(
      `INSERT INTO wallet_walletgrant
         (customer_id, source_reference, amount, offering_scope, created_at)
       VALUES ($1, $2, $3, $4::jsonb, $5)
       RETURNING id`,
      [
        customer.rows[0].id,
        "discount:FIXTURE100",
        100,
        JSON.stringify(["thesis"]),
        "2026-12-01T10:00:00Z",
      ],
    );
    await client.query(
      `INSERT INTO wallet_walletledgerentry
         (customer_id, grant_id, amount, created_at)
       VALUES ($1, $2, $3, $4)`,
      [
        customer.rows[0].id,
        grant.rows[0].id,
        100,
        "2026-12-01T10:00:00Z",
      ],
    );
    await client.query(
      `INSERT INTO wallet_walletallocation
         (grant_id, attempt_reference, amount, status, created_at)
       VALUES ($1, $2, $3, $4, $5)`,
      [
        grant.rows[0].id,
        "attempt-fixture-950401",
        40,
        "allocated",
        "2026-12-02T10:00:00Z",
      ],
    );

    const beforeRestart = await openWallet();
    expect(beforeRestart.status).toBe(200);
    expect(beforeRestart.body).toMatchObject({
      view: "wallet",
      balance: { available: 60, allocated: 40 },
    });
    expect(beforeRestart.body.message).toMatch(/قابل استفاده[^\n]*60/);
    expect(beforeRestart.body.message).toMatch(/تخصیص[^\n]*40/);

    await control("/__control/restart-server", "POST");

    const afterRestart = await openWallet();
    expect(afterRestart.status).toBe(200);
    expect(afterRestart.body).toMatchObject({
      view: "wallet",
      balance: { available: 60, allocated: 40 },
    });
    expect(afterRestart.body.message).toMatch(/قابل استفاده[^\n]*60/);
    expect(afterRestart.body.message).toMatch(/تخصیص[^\n]*40/);
  } finally {
    await client.end();
  }
});
