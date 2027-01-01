import pg from "pg";
import { expect, test } from "vitest";
import {
  createManagerSession,
  fetchAdminPage,
  postAdminForm,
} from "../harness/admin";
import { readHarnessState } from "../harness/state";

test("Adjustment audit traces a redacted change and a failed audit write rolls back credits and debits", async () => {
  const state = readHarnessState();
  const senderId = "110603";
  const displayName = "Trace Wallet Customer 110603";
  const sensitiveEmail = "trace110603@example.com";
  const sensitiveToken = "trace-token-110603";
  const sensitiveReason = `Credit for ${sensitiveEmail} token=${sensitiveToken}`;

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

  const client = new pg.Client({ ...state.database });
  await client.connect();
  const createFailureTrigger = async () => {
    await client.query(
      `CREATE OR REPLACE FUNCTION fail_spec11_t06_wallet_audit() RETURNS trigger AS $$
       BEGIN
         IF NEW.operation = 'adjust_wallet' THEN
           RAISE EXCEPTION 'injected wallet audit failure 110603';
         END IF;
         RETURN NEW;
       END;
       $$ LANGUAGE plpgsql`,
    );
    await client.query(
      "CREATE TRIGGER fail_spec11_t06_wallet_audit_trigger BEFORE INSERT ON audit_manageraction FOR EACH ROW EXECUTE FUNCTION fail_spec11_t06_wallet_audit()",
    );
  };
  const dropFailureTrigger = async () => {
    await client
      .query(
        "DROP TRIGGER IF EXISTS fail_spec11_t06_wallet_audit_trigger ON audit_manageraction",
      )
      .catch(() => {});
    await client
      .query("DROP FUNCTION IF EXISTS fail_spec11_t06_wallet_audit()")
      .catch(() => {});
  };

  try {
    await control("PUT", { memberships: { [senderId]: { status: "member" } } });
    expect((await openWallet()).status).toBe(200);
    const customer = await client.query(
      "SELECT id::int AS id FROM access_customer WHERE telegram_id = $1",
      [senderId],
    );
    expect(customer.rows).toHaveLength(1);
    const customerId = customer.rows[0].id as number;
    const username = `manager-${senderId}`;
    const sessionid = await createManagerSession(username);
    const adjustPath = `/admin/access/customer/${customerId}/adjust-wallet/`;
    const page = await fetchAdminPage(state, adjustPath, sessionid);
    expect(page.status, page.html.slice(0, 500)).toBe(200);

    await createFailureTrigger();
    const creditPayload = {
      operation: "credit",
      amount: "100",
      reason: sensitiveReason,
      expected_version: "0",
      correlation_key: "trace-wallet-credit-110603",
    };
    const failedCredit = await postAdminForm(
      state,
      adjustPath,
      sessionid,
      page,
      creditPayload,
    );
    expect(failedCredit.status, failedCredit.html.slice(0, 500)).toBe(503);
    expect(failedCredit.html).not.toContain("injected wallet audit failure");
    expect(
      await client.query(
        "SELECT wallet_version FROM access_customer WHERE id = $1",
        [customerId],
      ),
    ).toMatchObject({ rows: [{ wallet_version: 0 }] });
    expect(
      (
        await client.query(
          "SELECT count(*)::int AS count FROM wallet_walletgrant WHERE customer_id = $1",
          [customerId],
        )
      ).rows[0].count,
    ).toBe(0);
    expect(
      (
        await client.query(
          "SELECT count(*)::int AS count FROM wallet_walletledgerentry WHERE customer_id = $1",
          [customerId],
        )
      ).rows[0].count,
    ).toBe(0);
    expect(
      (
        await client.query(
          "SELECT count(*)::int AS count FROM audit_manageraction WHERE correlation_key = $1",
          ["trace-wallet-credit-110603"],
        )
      ).rows[0].count,
    ).toBe(0);
    await dropFailureTrigger();

    const credited = await postAdminForm(
      state,
      adjustPath,
      sessionid,
      page,
      creditPayload,
    );
    expect(credited.status, credited.html.slice(0, 500)).toBe(302);
    const creditActions = await client.query(
      `SELECT u.username, a.target_type, a.target_id, a.operation, a.reason,
              a.correlation_key, a.created_at, a."before", a."after"
       FROM audit_manageraction a
       JOIN auth_user u ON u.id = a.manager_id
       WHERE a.correlation_key = $1`,
      ["trace-wallet-credit-110603"],
    );
    expect(creditActions.rows).toHaveLength(1);
    const creditAction = creditActions.rows[0];
    expect(creditAction).toMatchObject({
      username,
      target_type: "customer",
      target_id: String(customerId),
      operation: "adjust_wallet",
      correlation_key: "trace-wallet-credit-110603",
      before: { available: 0, allocated: 0, wallet_version: 0 },
      after: { available: 100, allocated: 0, wallet_version: 1 },
    });
    expect(creditAction.reason).toContain("Credit for");
    expect(creditAction.reason).not.toContain(sensitiveEmail);
    expect(creditAction.reason).not.toContain(sensitiveToken);
    expect(creditAction.created_at).not.toBeNull();
    const serialized = JSON.stringify([
      creditAction.before,
      creditAction.after,
    ]);
    for (const forbidden of [displayName, sensitiveEmail, sensitiveToken]) {
      expect(serialized).not.toContain(forbidden);
    }

    await createFailureTrigger();
    const debitPayload = {
      operation: "debit",
      amount: "40",
      reason: "اصلاح موجودی",
      expected_version: "1",
      correlation_key: "trace-wallet-debit-110603",
    };
    const failedDebit = await postAdminForm(
      state,
      adjustPath,
      sessionid,
      page,
      debitPayload,
    );
    expect(failedDebit.status, failedDebit.html.slice(0, 500)).toBe(503);
    expect(
      await client.query(
        "SELECT wallet_version FROM access_customer WHERE id = $1",
        [customerId],
      ),
    ).toMatchObject({ rows: [{ wallet_version: 1 }] });
    expect(
      (
        await client.query(
          "SELECT count(*)::int AS count FROM wallet_walletgrant WHERE customer_id = $1",
          [customerId],
        )
      ).rows[0].count,
    ).toBe(1);
    expect(
      (
        await client.query(
          "SELECT count(*)::int AS count FROM wallet_walletledgerentry WHERE customer_id = $1",
          [customerId],
        )
      ).rows[0].count,
    ).toBe(1);
    expect(
      (
        await client.query(
          "SELECT count(*)::int AS count FROM audit_manageraction WHERE correlation_key = $1",
          ["trace-wallet-debit-110603"],
        )
      ).rows[0].count,
    ).toBe(0);
    expect((await openWallet()).body).toMatchObject({
      view: "wallet",
      balance: { available: 100, allocated: 0 },
    });
    await dropFailureTrigger();

    const debited = await postAdminForm(
      state,
      adjustPath,
      sessionid,
      page,
      debitPayload,
    );
    expect(debited.status, debited.html.slice(0, 500)).toBe(302);
    expect((await openWallet()).body).toMatchObject({
      view: "wallet",
      balance: { available: 60, allocated: 0 },
    });
    const debitActions = await client.query(
      `SELECT username, target_type, target_id, operation, "before", "after"
       FROM audit_manageraction a
       JOIN auth_user u ON u.id = a.manager_id
       WHERE a.correlation_key = $1`,
      ["trace-wallet-debit-110603"],
    );
    expect(debitActions.rows).toEqual([
      {
        username,
        target_type: "customer",
        target_id: String(customerId),
        operation: "adjust_wallet",
        before: { available: 100, allocated: 0, wallet_version: 1 },
        after: { available: 60, allocated: 0, wallet_version: 2 },
      },
    ]);
  } finally {
    await dropFailureTrigger();
    await client.end();
  }
}, 60_000);
