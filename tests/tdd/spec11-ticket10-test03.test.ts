import pg from "pg";
import { expect, test } from "vitest";
import { createManagerSession, fetchAdminPage } from "../harness/admin";
import {
  approveReportCheckout,
  dateReportReceipts,
  externalStarsRange,
  reportCustomer,
  reportDepositOrder,
  reportReceipt,
} from "../harness/reports";
import { readHarnessState } from "../harness/state";

test("Gross external Stars come from verified receipts across all payment purposes", async () => {
  const state = readHarnessState();
  const session = await createManagerSession("manager-111003");
  const client = new pg.Client({ ...state.database, database: state.database.name });
  const customerTelegramId = 111003;
  const reportDate = "1404/02/01";
  const receivedAt = "2025-04-21T12:00:00Z";
  await client.connect();
  try {
    const customer = await reportCustomer(client, customerTelegramId);
    const orderReference = "report-order-111003";
    await reportDepositOrder(client, customer, orderReference);

    async function expectGross(expected: number) {
      const page = await fetchAdminPage(state, externalStarsRange(reportDate), session);
      expect(page.status).toBe(200);
      expect(page.html.match(/<dd id="gross-stars">(-?\d+)<\/dd>/)?.[1]).toBe(String(expected));
      expect(page.html.match(/<dd id="net-stars">(-?\d+)<\/dd>/)?.[1]).toBe(String(expected));
    }

    const topUp = await approveReportCheckout(state, customerTelegramId, "pay:top_up:100", "report-top-up", 100);
    await topUp();
    const deposit = await approveReportCheckout(
      state, customerTelegramId, `pay:deposit:${orderReference}`, "report-deposit", 325,
    );
    // Both the approved attempt and the receipt fall in the selected period.
    await client.query(
      `UPDATE payments_paymentattempt SET created_at = $2, approved_at = $2
       WHERE customer_id = $1`, [customer, receivedAt],
    );
    await dateReportReceipts(client, customer, receivedAt);
    await expectGross(100);

    await deposit();
    await deposit();
    await deposit("report-conflicting-deposit");
    await dateReportReceipts(client, customer, receivedAt);
    await client.query(
      "UPDATE payments_paymentevent SET created_at = $2 WHERE customer_id = $1",
      [customer, receivedAt],
    );
    expect((await client.query(
      "SELECT amount FROM wallet_walletledgerentry WHERE customer_id = $1 ORDER BY id",
      [customer],
    )).rows).toEqual([{ amount: 100 }, { amount: -100 }]);
    await expectGross(425);

    await reportReceipt(client, customer, "report-final", 425, receivedAt, "final_payment");
    await reportReceipt(client, customer, "report-revision", 75, receivedAt, "revision_fee");
    await expectGross(925);
  } finally {
    await client.end();
  }
}, 30_000);
