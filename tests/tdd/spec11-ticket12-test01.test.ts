import pg from "pg";
import { expect, test } from "vitest";
import { createManagerSession, fetchAdminPage } from "../harness/admin";
import {
  approveReportCheckout,
  dateReportReceipts,
  externalStarsRange,
  reportCustomer,
  reportDepositOrder,
  settledValueRange,
  startReportCheckout,
  walletCreditRange,
} from "../harness/reports";
import { readHarnessState } from "../harness/state";

test("Reserved top-up shows 100 outstanding credit with 100 net receipts and zero settled value", async () => {
  const state = readHarnessState();
  const session = await createManagerSession("manager-111201");
  const client = new pg.Client({
    ...state.database,
    database: state.database.name,
  });
  const customerTelegramId = 111201;
  const reportDate = "1404/08/01";
  const receivedAt = "2025-10-23T12:00:00Z";
  const orderReference = "credit-reserved-111201";
  await client.connect();
  try {
    const customer = await reportCustomer(client, customerTelegramId);
    await reportDepositOrder(client, customer, orderReference);
    const topUp = await approveReportCheckout(
      state,
      customerTelegramId,
      "pay:top_up:100",
      "credit-top-up-111201",
      100,
    );
    await topUp();
    await startReportCheckout(
      state,
      customerTelegramId,
      `pay:deposit:${orderReference}`,
    );
    await dateReportReceipts(client, customer, receivedAt);
    await client.query(
      "UPDATE wallet_walletledgerentry SET created_at = $2 WHERE customer_id = $1",
      [customer, receivedAt],
    );
    const { rows: [balance] } = await client.query<{
      credited: number;
      allocated: number;
    }>(
      `SELECT
         COALESCE((SELECT SUM(amount) FROM wallet_walletledgerentry WHERE customer_id = $1), 0)::int AS credited,
         COALESCE((SELECT SUM(a.amount) FROM wallet_walletallocation a
                    JOIN wallet_walletgrant g ON g.id = a.grant_id
                   WHERE g.customer_id = $1 AND a.status = 'allocated'), 0)::int AS allocated`,
      [customer],
    );
    expect(balance).toEqual({ credited: 100, allocated: 100 });

    const receipts = await fetchAdminPage(
      state,
      externalStarsRange(reportDate),
      session,
    );
    expect(receipts.status, receipts.html.slice(0, 500)).toBe(200);
    expect(receipts.html).toMatch(/<dd id="net-stars">100<\/dd>/);

    const settled = await fetchAdminPage(
      state,
      settledValueRange(reportDate),
      session,
    );
    expect(settled.status, settled.html.slice(0, 500)).toBe(200);
    expect(settled.html).toMatch(/<dd id="net-settled">0<\/dd>/);

    const credit = await fetchAdminPage(
      state,
      walletCreditRange(reportDate),
      session,
    );
    expect(credit.status, credit.html.slice(0, 500)).toBe(200);
    expect(credit.html).toMatch(/<dd id="outstanding-credit">100<\/dd>/);
  } finally {
    await client.end();
  }
}, 30_000);
