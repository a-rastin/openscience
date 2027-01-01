import pg from "pg";
import { expect, test } from "vitest";
import {
  createManagerSession,
  fetchAdminPage,
  postAdminForm,
} from "../harness/admin";
import { runOutbox } from "../harness/outbox";
import { readHarnessState } from "../harness/state";

test("Adjustment retries commit once, changed input conflicts, stale edits show latest balance and racing debits never overspend", async () => {
  const state = readHarnessState();
  const senderId = "110604";
  const displayName = "مشتری 110604";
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
    const adjustPath = `/admin/access/customer/${customerId}/adjust-wallet/`;
    const [sessionA, sessionB] = await Promise.all([
      createManagerSession(`manager-${senderId}-a`),
      createManagerSession(`manager-${senderId}-b`),
    ]);
    const page = await fetchAdminPage(state, adjustPath, sessionA);
    expect(page.status, page.html.slice(0, 500)).toBe(200);

    const creditPayload = {
      operation: "credit",
      amount: "100",
      reason: "بازگشت اعتبار",
      expected_version: "0",
      correlation_key: "retry-credit-110604",
    };
    const first = await postAdminForm(
      state,
      adjustPath,
      sessionA,
      page,
      creditPayload,
    );
    expect(first.status, first.html.slice(0, 500)).toBe(302);
    const repeated = await postAdminForm(
      state,
      adjustPath,
      sessionA,
      page,
      creditPayload,
    );
    expect(repeated.status, repeated.html.slice(0, 500)).toBe(302);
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
          ["retry-credit-110604"],
        )
      ).rows[0].count,
    ).toBe(1);

    for (const changed of [
      { amount: "50" },
      { reason: "دلیل دیگر" },
      { expected_version: "1" },
    ]) {
      const conflict = await postAdminForm(state, adjustPath, sessionA, page, {
        ...creditPayload,
        ...changed,
      });
      expect(conflict.status, conflict.html.slice(0, 500)).toBe(409);
    }
    const currentCustomer = (
      await client.query(
        "SELECT wallet_version FROM access_customer WHERE id = $1",
        [customerId],
      )
    ).rows[0];
    expect(currentCustomer.wallet_version).toBe(1);
    expect(
      (
        await client.query(
          "SELECT count(*)::int AS count FROM audit_manageraction WHERE target_type = 'customer' AND target_id = $1",
          [String(customerId)],
        )
      ).rows[0].count,
    ).toBe(1);

    const reserved = await runOutbox([
      "wallet-reserve",
      "--payload",
      JSON.stringify({
        telegram_id: senderId,
        attempt_reference: attempt,
        kind: "deposit",
        offering: "thesis",
        amount_due: 40,
      }),
    ]);
    expect(reserved.code, reserved.stderr).toBe(0);
    expect((await openWallet()).body).toMatchObject({
      view: "wallet",
      balance: { available: 60, allocated: 40 },
    });

    const stale = await postAdminForm(state, adjustPath, sessionA, page, {
      operation: "credit",
      amount: "20",
      reason: "ویرایش منقضی",
      expected_version: "0",
      correlation_key: "stale-credit-110604",
    });
    expect(stale.status, stale.html.slice(0, 500)).toBe(409);
    expect(stale.html).toContain("Available: 60 Stars; Allocated: 40 Stars");
    expect(stale.html).toContain("Latest version is 1.");
    expect(
      (
        await client.query(
          "SELECT count(*)::int AS count FROM audit_manageraction WHERE correlation_key = $1",
          ["stale-credit-110604"],
        )
      ).rows[0].count,
    ).toBe(0);

    const released = await runOutbox([
      "wallet-release",
      "--payload",
      JSON.stringify({ telegram_id: senderId, attempt_reference: attempt }),
    ]);
    expect(released.code, released.stderr).toBe(0);

    const [pageA, pageB] = await Promise.all([
      fetchAdminPage(state, adjustPath, sessionA),
      fetchAdminPage(state, adjustPath, sessionB),
    ]);
    expect(pageA.status, pageA.html.slice(0, 500)).toBe(200);
    expect(pageB.status, pageB.html.slice(0, 500)).toBe(200);
    const [debitA, debitB] = await Promise.all([
      postAdminForm(state, adjustPath, sessionA, pageA, {
        operation: "debit",
        amount: "60",
        reason: "اصلاح موجودی الف",
        expected_version: "1",
        correlation_key: "race-debit-110604-a",
      }),
      postAdminForm(state, adjustPath, sessionB, pageB, {
        operation: "debit",
        amount: "60",
        reason: "اصلاح موجودی ب",
        expected_version: "1",
        correlation_key: "race-debit-110604-b",
      }),
    ]);
    expect([debitA.status, debitB.status].sort((a, b) => a - b)).toEqual([
      302, 409,
    ]);
    expect((await openWallet()).body).toMatchObject({
      view: "wallet",
      balance: { available: 40, allocated: 0 },
    });
    const ledger = await client.query(
      `SELECT amount FROM wallet_walletledgerentry
       WHERE customer_id = $1 ORDER BY id`,
      [customerId],
    );
    expect(ledger.rows.map((row) => row.amount)).toEqual([100, -60]);
    expect(
      (
        await client.query(
          "SELECT count(*)::int AS count FROM audit_manageraction WHERE target_type = 'customer' AND target_id = $1",
          [String(customerId)],
        )
      ).rows[0].count,
    ).toBe(2);
  } finally {
    await client.end();
  }
}, 30_000);
