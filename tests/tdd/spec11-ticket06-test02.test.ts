import pg from "pg";
import { expect, test } from "vitest";
import {
  createManagerSession,
  fetchAdminPage,
  postAdminForm,
} from "../harness/admin";
import { readHarnessState } from "../harness/state";

test("Adjustment validation rejects blank reasons and non-whole amounts while a compensating credit keeps the original ledger entry and grant", async () => {
  const state = readHarnessState();
  const senderId = "110602";
  const displayName = "مشتری 110602";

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
    const page = await fetchAdminPage(state, adjustPath, sessionid);
    expect(page.status, page.html.slice(0, 500)).toBe(200);

    for (const operation of ["credit", "debit"]) {
      const invalidPayloads: Record<string, string>[] = [
        { reason: "" },
        { reason: "   " },
        { amount: "0" },
        { amount: "-5" },
        { amount: "1.5" },
        { amount: "2.5" },
        { amount: "abc" },
      ];
      for (let index = 0; index < invalidPayloads.length; index++) {
        const rejected = await postAdminForm(
          state,
          adjustPath,
          sessionid,
          page,
          {
            operation,
            amount: "10",
            reason: "اصلاح موجودی",
            expected_version: "0",
            correlation_key: `invalid-${operation}-${index}-110602`,
            ...invalidPayloads[index],
          },
        );
        expect(rejected.status, rejected.html.slice(0, 500)).toBe(400);
      }
    }
    expect(
      (
        await client.query(
          "SELECT count(*)::int AS count FROM audit_manageraction WHERE target_type = 'customer' AND target_id = $1",
          [String(customerId)],
        )
      ).rows[0].count,
    ).toBe(0);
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

    const credited = await postAdminForm(state, adjustPath, sessionid, page, {
      operation: "credit",
      amount: "100",
      reason: "بازگشت اعتبار",
      expected_version: "0",
      correlation_key: "validate-credit-110602",
    });
    expect(credited.status, credited.html.slice(0, 500)).toBe(302);
    const grantId = (
      await client.query(
        "SELECT id::int AS id FROM wallet_walletgrant WHERE customer_id = $1",
        [customerId],
      )
    ).rows[0].id as number;

    for (let index = 0; index < 4; index++) {
      const rejected = await postAdminForm(state, adjustPath, sessionid, page, {
        operation: "debit",
        amount: index === 1 ? "0" : index === 2 ? "1.5" : index === 3 ? "-3" : "40",
        reason: index === 0 ? "   " : "اصلاح موجودی",
        expected_version: "1",
        correlation_key: `invalid-debit-${index}-110602`,
      });
      expect(rejected.status, rejected.html.slice(0, 500)).toBe(400);
    }
    const unchanged = await openWallet();
    expect(unchanged.body).toMatchObject({
      view: "wallet",
      balance: { available: 100, allocated: 0 },
    });

    const debited = await postAdminForm(state, adjustPath, sessionid, page, {
      operation: "debit",
      amount: "40",
      reason: "اصلاح موجودی",
      expected_version: "1",
      correlation_key: "validate-debit-110602",
    });
    expect(debited.status, debited.html.slice(0, 500)).toBe(302);
    const originalDebit = (
      await client.query(
        `SELECT id::int AS id, grant_id::int AS grant_id
         FROM wallet_walletledgerentry
         WHERE customer_id = $1 AND amount = -40`,
        [customerId],
      )
    ).rows[0] as { id: number; grant_id: number };
    expect(originalDebit.grant_id).toBe(grantId);

    const corrected = await postAdminForm(state, adjustPath, sessionid, page, {
      operation: "credit",
      amount: "40",
      reason: "اصلاح برداشت اشتباه",
      expected_version: "2",
      correlation_key: "validate-correct-110602",
    });
    expect(corrected.status, corrected.html.slice(0, 500)).toBe(302);
    const wallet = await openWallet();
    expect(wallet.body).toMatchObject({
      view: "wallet",
      balance: { available: 100, allocated: 0 },
    });
    expect(
      (
        await client.query(
          "SELECT count(*)::int AS count FROM wallet_walletgrant WHERE customer_id = $1",
          [customerId],
        )
      ).rows[0].count,
    ).toBe(1);
    const ledger = await client.query(
      `SELECT id::int AS id, grant_id::int AS grant_id, amount
       FROM wallet_walletledgerentry WHERE customer_id = $1 ORDER BY id`,
      [customerId],
    );
    expect(ledger.rows).toEqual([
      { id: expect.any(Number), grant_id: grantId, amount: 100 },
      { id: originalDebit.id, grant_id: grantId, amount: -40 },
      { id: expect.any(Number), grant_id: grantId, amount: 40 },
    ]);
  } finally {
    await client.end();
  }
}, 30_000);
