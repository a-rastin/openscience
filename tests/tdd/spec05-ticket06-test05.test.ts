import pg from "pg";
import { expect, test } from "vitest";
import {
  createManagerSession,
  fetchAdminPage,
  postAdminForm,
} from "../harness/admin";
import { runOutbox } from "../harness/outbox";
import { readHarnessState } from "../harness/state";

test("Racing a 120-Star reservation and a 61-Star deduction against 180 yields a serial outcome", async () => {
  const state = readHarnessState();
  const senderId = "9506107";
  const displayName = "مشتری 9506107";
  const attempt = `attempt-race-${senderId}`;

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
        `discount:RACESHOP100-${senderId}`,
        JSON.stringify([]),
        "2026-12-03T09:00:00Z",
      ],
    );
    const thesisOnly = await client.query(
      `INSERT INTO wallet_walletgrant
         (customer_id, source_reference, amount, offering_scope, created_at)
       VALUES ($1, $2, 80, $3::jsonb, $4)
       RETURNING id::int AS id`,
      [
        customerId,
        `discount:RACETHESIS80-${senderId}`,
        JSON.stringify(["thesis"]),
        "2026-12-03T10:00:00Z",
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
        [customerId, grantId, amount, "2026-12-03T09:00:00Z"],
      );
    }

    const adjustPath = `/admin/access/customer/${customerId}/adjust-wallet/`;
    const session = await createManagerSession("manager-9506107");
    const page = await fetchAdminPage(state, adjustPath, session);
    expect(page.status, page.html.slice(0, 500)).toBe(200);

    const reserve = async () => {
      const completed = await runOutbox([
        "wallet-reserve",
        "--payload",
        JSON.stringify({
          telegram_id: senderId,
          attempt_reference: attempt,
          kind: "deposit",
          offering: "thesis",
          amount_due: 120,
        }),
      ]);
      expect(completed.code, completed.stderr).toBe(0);
      return JSON.parse(completed.stdout) as {
        allocations: Array<{ grant_id: number; amount: number }>;
        credit_applied: number;
        stars_due: number;
      };
    };

    const [debit, reservation] = await Promise.all([
      postAdminForm(state, adjustPath, session, page, {
        operation: "debit",
        amount: "61",
        reason: "اصلاح موجودی",
        expected_version: "0",
        correlation_key: "race-reserved-debit-9506107",
      }),
      reserve(),
    ]);

    const allocations = await client.query(
      `SELECT grant_id::int AS grant_id, amount, status
       FROM wallet_walletallocation
       WHERE attempt_reference = $1 ORDER BY id`,
      [attempt],
    );
    const ledger = await client.query(
      `SELECT amount FROM wallet_walletledgerentry
       WHERE customer_id = $1 ORDER BY id`,
      [customerId],
    );
    const wallet = await openWallet();
    expect(wallet.status).toBe(200);

    if (debit.status === 409) {
      expect(reservation).toEqual({
        attempt_reference: attempt,
        allocations: [
          { grant_id: thesisOnly.rows[0].id, amount: 80 },
          { grant_id: unrestricted.rows[0].id, amount: 40 },
        ],
        credit_applied: 120,
        stars_due: 0,
      });
      expect(allocations.rows).toEqual([
        {
          grant_id: thesisOnly.rows[0].id,
          amount: 80,
          status: "allocated",
        },
        {
          grant_id: unrestricted.rows[0].id,
          amount: 40,
          status: "allocated",
        },
      ]);
      expect(ledger.rows.map((row) => row.amount)).toEqual([100, 80]);
      expect(wallet.body).toMatchObject({
        view: "wallet",
        balance: { available: 60, allocated: 120 },
      });
    } else if (debit.status === 302) {
      expect(reservation).toEqual({
        attempt_reference: attempt,
        allocations: [
          { grant_id: thesisOnly.rows[0].id, amount: 80 },
          { grant_id: unrestricted.rows[0].id, amount: 39 },
        ],
        credit_applied: 119,
        stars_due: 1,
      });
      expect(allocations.rows).toEqual([
        {
          grant_id: thesisOnly.rows[0].id,
          amount: 80,
          status: "allocated",
        },
        {
          grant_id: unrestricted.rows[0].id,
          amount: 39,
          status: "allocated",
        },
      ]);
      expect(ledger.rows.map((row) => row.amount)).toEqual([100, 80, -61]);
      expect(wallet.body).toMatchObject({
        view: "wallet",
        balance: { available: 0, allocated: 119 },
      });
    } else {
      throw new Error(`unexpected debit status ${debit.status}: ${debit.html}`);
    }

    const grants = await client.query(
      `SELECT id::int AS id, amount, offering_scope
       FROM wallet_walletgrant
       WHERE customer_id = $1 ORDER BY id`,
      [customerId],
    );
    expect(grants.rows).toEqual([
      { id: unrestricted.rows[0].id, amount: 100, offering_scope: [] },
      { id: thesisOnly.rows[0].id, amount: 80, offering_scope: ["thesis"] },
    ]);
  } finally {
    await client.end();
  }
}, 60_000);
