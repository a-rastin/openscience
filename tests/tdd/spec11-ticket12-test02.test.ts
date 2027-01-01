import pg from "pg";
import { expect, test } from "vitest";
import { createManagerSession, fetchAdminPage } from "../harness/admin";
import {
  approveReportCheckout,
  externalStarsRange,
  reportCustomer,
  reportDepositOrder,
  settledValueRange,
  walletCreditRange,
} from "../harness/reports";
import { readHarnessState } from "../harness/state";

test("Settled mixed Deposit shows 425 receipts and settled value with zero outstanding credit", async () => {
  const state = readHarnessState();
  const session = await createManagerSession("manager-111202");
  const client = new pg.Client({
    ...state.database,
    database: state.database.name,
  });
  const customerTelegramId = 111202;
  const orderReference = "credit-settled-111202";
  const firstDate = "1404/08/01";
  const secondDate = "1404/08/02";
  const topUpAt = "2025-10-23T12:00:00Z";
  const settledAt = "2025-10-24T12:00:00Z";
  await client.connect();
  try {
    const customer = await reportCustomer(client, customerTelegramId);
    await reportDepositOrder(client, customer, orderReference);
    const topUp = await approveReportCheckout(
      state,
      customerTelegramId,
      "pay:top_up:100",
      "credit-settle-top-up-111202",
      100,
    );
    await topUp();
    await client.query(
      "UPDATE payments_paymentreceipt SET created_at = $2 WHERE customer_id = $1 AND purpose = 'top_up'",
      [customer, topUpAt],
    );
    await client.query(
      "UPDATE wallet_walletledgerentry SET created_at = $2 WHERE customer_id = $1",
      [customer, topUpAt],
    );
    const deposit = await approveReportCheckout(
      state,
      customerTelegramId,
      `pay:deposit:${orderReference}`,
      "credit-settle-deposit-111202",
      325,
    );
    await deposit();
    await client.query(
      "UPDATE payments_paymentreceipt SET created_at = $2 WHERE customer_id = $1 AND purpose = 'deposit'",
      [customer, settledAt],
    );
    await client.query(
      "UPDATE wallet_walletledgerentry SET created_at = $2 WHERE customer_id = $1 AND allocation_id IS NOT NULL",
      [customer, settledAt],
    );

    const receipts = await fetchAdminPage(
      state,
      externalStarsRange(firstDate, secondDate),
      session,
    );
    expect(receipts.status, receipts.html.slice(0, 500)).toBe(200);
    expect(receipts.html).toMatch(/<dd id="net-stars">425<\/dd>/);

    const settled = await fetchAdminPage(
      state,
      settledValueRange(firstDate, secondDate),
      session,
    );
    expect(settled.status, settled.html.slice(0, 500)).toBe(200);
    expect(settled.html).toMatch(/<dd id="net-settled">425<\/dd>/);
    expect(settled.html).toMatch(/<dd id="purpose-deposit-net">425<\/dd>/);

    const credit = await fetchAdminPage(
      state,
      walletCreditRange(firstDate, secondDate),
      session,
    );
    expect(credit.status, credit.html.slice(0, 500)).toBe(200);
    expect(credit.html).toMatch(/<dd id="outstanding-credit">0<\/dd>/);
    expect(credit.html).toContain('href="#wallet-credit-detail"');
    const { rows: grants } = await client.query<{ id: string }>(
      "SELECT id FROM wallet_walletgrant WHERE customer_id = $1",
      [customer],
    );
    const { rows: entries } = await client.query<{
      id: string;
      amount: number;
    }>(
      "SELECT id, amount FROM wallet_walletledgerentry WHERE customer_id = $1 ORDER BY id",
      [customer],
    );
    expect(entries).toHaveLength(2);
    for (const grant of grants) {
      expect(credit.html).toContain(
        `/admin/wallet/walletgrant/${grant.id}/change/`,
      );
    }
    for (const entry of entries) {
      expect(credit.html).toContain(
        `/admin/wallet/walletledgerentry/${entry.id}/change/`,
      );
      expect(credit.html).toMatch(
        new RegExp(
          `<li data-entry="${entry.id}"[^>]*data-amount="${entry.amount}"`,
        ),
      );
    }
  } finally {
    await client.end();
  }
}, 30_000);
