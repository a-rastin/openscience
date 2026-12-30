import pg from "pg";
import { expect, test } from "vitest";
import {
  createManagerSession,
  fetchAdminPage,
  postAdminForm,
} from "../harness/admin";
import { readHarnessState } from "../harness/state";

test("A signed-in Manager deducts 40 Stars with a reason and the Customer sees 60 available with a traceable ledger debit", async () => {
  const state = readHarnessState();
  const senderId = "950602";
  const displayName = "مشتری 950602";
  const creditKey = "credit-key-950602";
  const debitKey = "debit-key-950602";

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
    const sessionid = await createManagerSession(`manager-${senderId}`);
    const adjustPath = `/admin/access/customer/${customerId}/adjust-wallet/`;

    const creditPage = await fetchAdminPage(state, adjustPath, sessionid);
    expect(creditPage.status, creditPage.html.slice(0, 500)).toBe(200);
    const credit = await postAdminForm(state, adjustPath, sessionid, creditPage, {
      operation: "credit",
      amount: "100",
      reason: "بازگشت اعتبار",
      expected_version: "0",
      correlation_key: creditKey,
    });
    expect(credit.status, credit.html.slice(0, 500)).toBe(302);

    const debitPage = await fetchAdminPage(state, adjustPath, sessionid);
    expect(debitPage.status, debitPage.html.slice(0, 500)).toBe(200);
    const debit = await postAdminForm(state, adjustPath, sessionid, debitPage, {
      operation: "debit",
      amount: "40",
      reason: "اصلاح موجودی",
      expected_version: "1",
      correlation_key: debitKey,
    });
    expect(debit.status, debit.html.slice(0, 500)).toBe(302);

    const wallet = await openWallet();
    expect(wallet.status).toBe(200);
    expect(wallet.body).toMatchObject({
      view: "wallet",
      balance: { available: 60, allocated: 0 },
    });

    const grants = await client.query(
      `SELECT id::int AS id FROM wallet_walletgrant WHERE customer_id = $1`,
      [customerId],
    );
    expect(grants.rows).toHaveLength(1);
    const ledger = await client.query(
      `SELECT grant_id::int AS grant_id, amount
       FROM wallet_walletledgerentry WHERE customer_id = $1
       ORDER BY id`,
      [customerId],
    );
    expect(ledger.rows).toEqual([
      { grant_id: grants.rows[0].id, amount: 100 },
      { grant_id: grants.rows[0].id, amount: -40 },
    ]);

    const action = await client.query(
      `SELECT reason, "before", "after"
       FROM audit_manageraction WHERE correlation_key = $1`,
      [debitKey],
    );
    expect(action.rows).toHaveLength(1);
    expect(action.rows[0]).toMatchObject({
      reason: "اصلاح موجودی",
      before: { available: 100, allocated: 0, wallet_version: 1 },
      after: { available: 60, allocated: 0, wallet_version: 2 },
    });
  } finally {
    await client.end();
  }
}, 30_000);
