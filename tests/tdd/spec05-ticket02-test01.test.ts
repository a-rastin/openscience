import pg from "pg";
import { expect, test } from "vitest";
import {
  createManagerSession,
  fetchAdminPage,
  postAdminForm,
} from "../harness/admin";
import { readHarnessState } from "../harness/state";

test("A signed-in Manager adds 100 Stars with a reason and the Customer sees traceable Wallet credit and Manager audit", async () => {
  const state = readHarnessState();
  const senderId = "950601";
  const displayName = "مشتری 950601";
  const key = "credit-key-950601";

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
    const username = `manager-${senderId}`;
    const sessionid = await createManagerSession(username);

    const change = await fetchAdminPage(
      state,
      `/admin/access/customer/${customerId}/change/`,
      sessionid,
    );
    expect(change.status, change.html.slice(0, 500)).toBe(200);
    expect(change.html).toContain(
      `/admin/access/customer/${customerId}/adjust-wallet/`,
    );

    const adjustPath = `/admin/access/customer/${customerId}/adjust-wallet/`;
    const page = await fetchAdminPage(state, adjustPath, sessionid);
    expect(page.status, page.html.slice(0, 500)).toBe(200);
    for (const field of [
      "operation",
      "amount",
      "reason",
      "expected_version",
      "correlation_key",
    ]) {
      expect(page.html).toContain(`name="${field}"`);
    }

    const response = await postAdminForm(state, adjustPath, sessionid, page, {
      operation: "credit",
      amount: "100",
      reason: "بازگشت اعتبار",
      expected_version: "0",
      correlation_key: key,
    });
    expect(response.status, response.html.slice(0, 500)).toBe(302);

    const wallet = await openWallet();
    expect(wallet.status).toBe(200);
    expect(wallet.body).toMatchObject({
      view: "wallet",
      balance: { available: 100, allocated: 0 },
    });

    const grants = await client.query(
      `SELECT id::int AS id, source_reference
       FROM wallet_walletgrant WHERE customer_id = $1`,
      [customerId],
    );
    expect(grants.rows).toHaveLength(1);
    expect(grants.rows[0].source_reference).toContain(key);
    const ledger = await client.query(
      `SELECT grant_id::int AS grant_id, amount
       FROM wallet_walletledgerentry WHERE customer_id = $1
       ORDER BY id`,
      [customerId],
    );
    expect(ledger.rows).toEqual([
      { grant_id: grants.rows[0].id, amount: 100 },
    ]);

    const action = await client.query(
      `SELECT u.username, a.target_type, a.target_id, a.operation, a.reason,
              a.correlation_key, a.created_at, a."before", a."after"
       FROM audit_manageraction a
       JOIN auth_user u ON u.id = a.manager_id
       WHERE a.correlation_key = $1`,
      [key],
    );
    expect(action.rows).toHaveLength(1);
    const row = action.rows[0];
    expect(row.username).toBe(username);
    expect(row.target_type).toBe("customer");
    expect(row.target_id).toBe(String(customerId));
    expect(row.operation).toBe("adjust_wallet");
    expect(row.reason).toBe("بازگشت اعتبار");
    expect(row.correlation_key).toBe(key);
    expect(row.created_at).not.toBeNull();
    expect(row.before).toEqual({
      available: 0,
      allocated: 0,
      wallet_version: 0,
    });
    expect(row.after).toEqual({
      available: 100,
      allocated: 0,
      wallet_version: 1,
    });
    const auditText = JSON.stringify([row.before, row.after]);
    expect(auditText).not.toContain(displayName);
    expect(auditText).not.toContain(senderId);
  } finally {
    await client.end();
  }
}, 30_000);
