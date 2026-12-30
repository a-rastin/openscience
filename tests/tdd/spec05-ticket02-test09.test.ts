import pg from "pg";
import { expect, test } from "vitest";
import {
  createManagerSession,
  fetchAdminPage,
  postAdminForm,
} from "../harness/admin";
import { readHarnessState } from "../harness/state";

test("Two racing 60-Star deductions against 100 available let exactly one succeed and leave 40", async () => {
  const state = readHarnessState();
  const senderId = "950609";
  const displayName = "مشتری 950609";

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
      `SELECT id::int AS id FROM access_customer WHERE telegram_id = $1`,
      [senderId],
    );
    expect(customer.rows).toHaveLength(1);
    const customerId = customer.rows[0].id as number;
    const adjustPath = `/admin/access/customer/${customerId}/adjust-wallet/`;
    const [sessionA, sessionB] = await Promise.all([
      createManagerSession(`manager-${senderId}-a`),
      createManagerSession(`manager-${senderId}-b`),
    ]);

    const seedPage = await fetchAdminPage(state, adjustPath, sessionA);
    expect(seedPage.status, seedPage.html.slice(0, 500)).toBe(200);
    const seed = await postAdminForm(state, adjustPath, sessionA, seedPage, {
      operation: "credit",
      amount: "100",
      reason: "بازگشت اعتبار",
      expected_version: "0",
      correlation_key: "race-credit-950609",
    });
    expect(seed.status, seed.html.slice(0, 500)).toBe(302);

    const [pageA, pageB] = await Promise.all([
      fetchAdminPage(state, adjustPath, sessionA),
      fetchAdminPage(state, adjustPath, sessionB),
    ]);
    expect(pageA.status, pageA.html.slice(0, 500)).toBe(200);
    expect(pageB.status, pageB.html.slice(0, 500)).toBe(200);

    const [resultA, resultB] = await Promise.all([
      postAdminForm(state, adjustPath, sessionA, pageA, {
        operation: "debit",
        amount: "60",
        reason: "اصلاح موجودی الف",
        expected_version: "1",
        correlation_key: "race-debit-950609-a",
      }),
      postAdminForm(state, adjustPath, sessionB, pageB, {
        operation: "debit",
        amount: "60",
        reason: "اصلاح موجودی ب",
        expected_version: "1",
        correlation_key: "race-debit-950609-b",
      }),
    ]);
    expect([resultA.status, resultB.status].sort((a, b) => a - b)).toEqual([
      302, 409,
    ]);

    const wallet = await openWallet();
    expect(wallet.status).toBe(200);
    expect(wallet.body).toMatchObject({
      view: "wallet",
      balance: { available: 40, allocated: 0 },
    });

    const ledger = await client.query(
      `SELECT amount FROM wallet_walletledgerentry
       WHERE customer_id = $1 ORDER BY id`,
      [customerId],
    );
    expect(ledger.rows.map((row) => row.amount)).toEqual([100, -60]);
    const actions = await client.query(
      `SELECT count(*)::int AS count FROM audit_manageraction
       WHERE target_type = 'customer' AND target_id = $1`,
      [String(customerId)],
    );
    expect(actions.rows[0].count).toBe(2);
  } finally {
    await client.end();
  }
}, 30_000);
