import pg from "pg";
import { expect, test } from "vitest";
import { createManagerSession, fetchAdminPage } from "../harness/admin";
import {
  approveReportCheckout,
  reportCustomer,
  reportDepositOrder,
  settledValueRange,
} from "../harness/reports";
import { readHarnessState } from "../harness/state";

test("Mixed Wallet and external Deposit settles once while top-ups add no settled value", async () => {
  const state = readHarnessState();
  const session = await createManagerSession("manager-111101");
  const client = new pg.Client({
    ...state.database,
    database: state.database.name,
  });
  const customerTelegramId = 111101;
  const reportDate = "1404/08/01";
  const settledAt = "2025-10-23T12:00:00Z";
  const orderReference = "settled-deposit-111101";
  await client.connect();
  try {
    const customer = await reportCustomer(client, customerTelegramId);
    await reportDepositOrder(client, customer, orderReference);
    const topUp = await approveReportCheckout(
      state,
      customerTelegramId,
      "pay:top_up:100",
      "settled-top-up-111101",
      100,
    );
    await topUp();
    const deposit = await approveReportCheckout(
      state,
      customerTelegramId,
      `pay:deposit:${orderReference}`,
      "settled-deposit-charge-111101",
      325,
    );
    await deposit();
    await client.query(
      "UPDATE payments_paymentreceipt SET created_at = $2 WHERE customer_id = $1",
      [customer, settledAt],
    );
    await client.query(
      "UPDATE wallet_walletledgerentry SET created_at = $2 WHERE customer_id = $1",
      [customer, settledAt],
    );

    const page = await fetchAdminPage(
      state,
      settledValueRange(reportDate),
      session,
    );
    expect(page.status, page.html.slice(0, 500)).toBe(200);
    expect(page.html).toMatch(/<dd id="net-settled">425<\/dd>/);
    expect(page.html).toMatch(/<dd id="purpose-deposit-net">425<\/dd>/);
    expect(page.html).toMatch(/<dd id="source-deposit-wallet-net">100<\/dd>/);
    expect(page.html).toMatch(/<dd id="source-deposit-external-net">325<\/dd>/);
    const { rows: receipts } = await client.query<{
      id: string;
      purpose: string;
    }>(
      "SELECT id, purpose FROM payments_paymentreceipt WHERE customer_id = $1 ORDER BY id",
      [customer],
    );
    const topUpReceipt = receipts.find((row) => row.purpose === "top_up")!;
    const depositReceipt = receipts.find((row) => row.purpose === "deposit")!;
    expect(page.html).toContain(
      `/admin/payments/paymentreceipt/${depositReceipt.id}/change/`,
    );
    expect(page.html).not.toContain(
      `/admin/payments/paymentreceipt/${topUpReceipt.id}/change/`,
    );
  } finally {
    await client.end();
  }
}, 30_000);
