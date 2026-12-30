import pg from "pg";
import { expect, test } from "vitest";
import { runOutbox } from "../harness/outbox";
import { readHarnessState } from "../harness/state";

test("Expiry before approval releases reserved credit for a separate attempt", async () => {
  const state = readHarnessState();
  const senderId = "9506102";
  const displayName = "مشتری 9506102";
  const attempt = `attempt-expire-${senderId}`;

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
    await control("PUT", { memberships: { [senderId]: { status: "member" } } });
    expect((await openWallet()).status).toBe(200);
    const customer = await client.query(
      "SELECT id::int AS id FROM access_customer WHERE telegram_id = $1",
      [senderId],
    );
    expect(customer.rows).toHaveLength(1);
    const customerId = customer.rows[0].id as number;

    const unrestricted = await client.query(
      `INSERT INTO wallet_walletgrant
         (customer_id, source_reference, amount, offering_scope, created_at)
       VALUES ($1, $2, 100, $3::jsonb, $4)
       RETURNING id::int AS id`,
      [
        customerId,
        `discount:EXPIRESHOP-${senderId}`,
        JSON.stringify([]),
        "2026-12-02T09:00:00Z",
      ],
    );
    const thesisOnly = await client.query(
      `INSERT INTO wallet_walletgrant
         (customer_id, source_reference, amount, offering_scope, created_at)
       VALUES ($1, $2, 80, $3::jsonb, $4)
       RETURNING id::int AS id`,
      [
        customerId,
        `discount:EXPIRETHESIS-${senderId}`,
        JSON.stringify(["thesis"]),
        "2026-12-02T10:00:00Z",
      ],
    );
    for (const [grantId, amount] of [
      [unrestricted.rows[0].id, 100],
      [thesisOnly.rows[0].id, 80],
    ] as const) {
      await client.query(
        `INSERT INTO wallet_walletledgerentry
           (customer_id, grant_id, amount, created_at)
         VALUES ($1, $2, $3, $4)`,
        [customerId, grantId, amount, "2026-12-02T09:00:00Z"],
      );
    }

    const reserved = await runOutbox([
      "wallet-reserve",
      "--payload",
      JSON.stringify({
        telegram_id: senderId,
        attempt_reference: attempt,
        kind: "final_payment",
        offering: "thesis",
        amount_due: 120,
      }),
    ]);
    expect(reserved.code, reserved.stderr).toBe(0);
    expect(JSON.parse(reserved.stdout).stars_due).toBe(0);

    const released = await runOutbox([
      "wallet-release",
      "--payload",
      JSON.stringify({
        telegram_id: senderId,
        attempt_reference: attempt,
      }),
    ]);
    expect(released.code, released.stderr).toBe(0);
    expect(JSON.parse(released.stdout)).toEqual({
      attempt_reference: attempt,
      released: 120,
      available: 180,
      allocated: 0,
    });

    const allocations = await client.query(
      `SELECT grant_id::int AS grant_id, amount, status
       FROM wallet_walletallocation
       WHERE attempt_reference = $1 ORDER BY id`,
      [attempt],
    );
    expect(allocations.rows).toEqual([
      { grant_id: thesisOnly.rows[0].id, amount: 80, status: "released" },
      { grant_id: unrestricted.rows[0].id, amount: 40, status: "released" },
    ]);
    const grants = await client.query(
      `SELECT amount, offering_scope
       FROM wallet_walletgrant
       WHERE customer_id = $1 ORDER BY id`,
      [customerId],
    );
    expect(grants.rows).toEqual([
      { amount: 100, offering_scope: [] },
      { amount: 80, offering_scope: ["thesis"] },
    ]);
    const ledger = await client.query(
      `SELECT amount FROM wallet_walletledgerentry
       WHERE customer_id = $1 ORDER BY id`,
      [customerId],
    );
    expect(ledger.rows.map((row) => row.amount)).toEqual([100, 80]);

    const wallet = await openWallet();
    expect(wallet.status).toBe(200);
    expect(wallet.body).toMatchObject({
      view: "wallet",
      balance: { available: 180, allocated: 0 },
    });
    expect(wallet.body.message).toMatch(/قابل استفاده[^\n]*180/);
    expect(wallet.body.message).toMatch(/تخصیص[^\n]*0/);
  } finally {
    await client.end();
  }
}, 30_000);
