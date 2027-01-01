import pg from "pg";
import { expect, test } from "vitest";
import {
  createManagerSession,
  fetchAdminPage,
  postAdminForm,
} from "../harness/admin";
import { runOutbox } from "../harness/outbox";
import { readHarnessState } from "../harness/state";

test("Manager debit against reserved credit is rejected while a partial debit and compensating credit keep the original grant", async () => {
  const state = readHarnessState();
  const senderId = "110601";
  const displayName = "مشتری 110601";
  const attempt = `attempt-reserved-${senderId}`;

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

  try {
    await control("PUT", { memberships: { [senderId]: { status: "member" } } });
    expect((await openWallet()).status).toBe(200);
    const customer = await client.query(
      "SELECT id::int AS id FROM access_customer WHERE telegram_id = $1",
      [senderId],
    );
    expect(customer.rows).toHaveLength(1);
    const customerId = customer.rows[0].id as number;
    const sessionid = await createManagerSession(`manager-${senderId}`);
    const adjustPath = `/admin/access/customer/${customerId}/adjust-wallet/`;

    const creditPage = await fetchAdminPage(state, adjustPath, sessionid);
    expect(creditPage.status, creditPage.html.slice(0, 500)).toBe(200);
    const credit = await postAdminForm(
      state,
      adjustPath,
      sessionid,
      creditPage,
      {
        operation: "credit",
        amount: "100",
        reason: "بازگشت اعتبار",
        expected_version: "0",
        correlation_key: "reserved-credit-110601",
      },
    );
    expect(credit.status, credit.html.slice(0, 500)).toBe(302);
    const grants = await client.query(
      "SELECT id::int AS id FROM wallet_walletgrant WHERE customer_id = $1",
      [customerId],
    );
    expect(grants.rows).toHaveLength(1);
    const grantId = grants.rows[0].id as number;

    const reserved = await runOutbox([
      "wallet-reserve",
      "--payload",
      JSON.stringify({
        telegram_id: senderId,
        attempt_reference: attempt,
        kind: "deposit",
        offering: "thesis",
        amount_due: 80,
      }),
    ]);
    expect(reserved.code, reserved.stderr).toBe(0);
    const walletReserved = await openWallet();
    expect(walletReserved.body).toMatchObject({
      view: "wallet",
      balance: { available: 20, allocated: 80 },
    });

    const rejected = await postAdminForm(state, adjustPath, sessionid, creditPage, {
      operation: "debit",
      amount: "21",
      reason: "اصلاح موجودی",
      expected_version: "1",
      correlation_key: "reserved-debit-reject-110601",
    });
    expect(rejected.status, rejected.html.slice(0, 500)).toBe(409);
    const walletRejected = await openWallet();
    expect(walletRejected.body).toMatchObject({
      view: "wallet",
      balance: { available: 20, allocated: 80 },
    });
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
          ["reserved-debit-reject-110601"],
        )
      ).rows[0].count,
    ).toBe(0);

    const debited = await postAdminForm(state, adjustPath, sessionid, creditPage, {
      operation: "debit",
      amount: "20",
      reason: "اصلاح موجودی",
      expected_version: "1",
      correlation_key: "reserved-debit-110601",
    });
    expect(debited.status, debited.html.slice(0, 500)).toBe(302);
    const walletDebited = await openWallet();
    expect(walletDebited.body).toMatchObject({
      view: "wallet",
      balance: { available: 0, allocated: 80 },
    });
    const allocations = await client.query(
      `SELECT grant_id::int AS grant_id, amount, status
       FROM wallet_walletallocation WHERE attempt_reference = $1 ORDER BY id`,
      [attempt],
    );
    expect(allocations.rows).toEqual([
      { grant_id: grantId, amount: 80, status: "allocated" },
    ]);
    const ledger = await client.query(
      `SELECT grant_id::int AS grant_id, amount
       FROM wallet_walletledgerentry WHERE customer_id = $1 ORDER BY id`,
      [customerId],
    );
    expect(ledger.rows).toEqual([
      { grant_id: grantId, amount: 100 },
      { grant_id: grantId, amount: -20 },
    ]);

    const released = await runOutbox([
      "wallet-release",
      "--payload",
      JSON.stringify({ telegram_id: senderId, attempt_reference: attempt }),
    ]);
    expect(released.code, released.stderr).toBe(0);
    expect(JSON.parse(released.stdout)).toEqual({
      attempt_reference: attempt,
      released: 80,
      available: 80,
      allocated: 0,
    });

    const corrected = await postAdminForm(
      state,
      adjustPath,
      sessionid,
      creditPage,
      {
        operation: "credit",
        amount: "20",
        reason: "اصلاح برداشت اشتباه",
        expected_version: "2",
        correlation_key: "reserved-credit-fix-110601",
      },
    );
    expect(corrected.status, corrected.html.slice(0, 500)).toBe(302);
    const walletCorrected = await openWallet();
    expect(walletCorrected.body).toMatchObject({
      view: "wallet",
      balance: { available: 100, allocated: 0 },
    });
    const grantsAfter = await client.query(
      `SELECT id::int AS id, amount, offering_scope
       FROM wallet_walletgrant WHERE customer_id = $1 ORDER BY id`,
      [customerId],
    );
    expect(grantsAfter.rows).toEqual([
      { id: grantId, amount: 100, offering_scope: [] },
    ]);
    const ledgerAfter = await client.query(
      `SELECT grant_id::int AS grant_id, amount
       FROM wallet_walletledgerentry WHERE customer_id = $1 ORDER BY id`,
      [customerId],
    );
    expect(ledgerAfter.rows).toEqual([
      { grant_id: grantId, amount: 100 },
      { grant_id: grantId, amount: -20 },
      { grant_id: grantId, amount: 20 },
    ]);
  } finally {
    await client.end();
  }
}, 30_000);
