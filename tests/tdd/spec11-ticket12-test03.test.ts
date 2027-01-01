import pg from "pg";
import { expect, test } from "vitest";
import {
  createManagerSession,
  fetchAdminPage,
  postAdminForm,
} from "../harness/admin";
import { runOutbox } from "../harness/outbox";
import {
  approveReportCheckout,
  externalStarsRange,
  reportCustomer,
  reportDepositOrder,
  settledValueRange,
  walletCreditRange,
} from "../harness/reports";
import { readHarnessState } from "../harness/state";

test("Refunded Deposit restores 100 credit while keeping its original grant restrictions visible", async () => {
  const state = readHarnessState();
  const session = await createManagerSession("manager-111203");
  const client = new pg.Client({
    ...state.database,
    database: state.database.name,
  });
  const customerTelegramId = 111203;
  const orderReference = "credit-refund-111203";
  const effectKey = `refund:${orderReference}:v2`;
  const firstDate = "1404/08/01";
  const thirdDate = "1404/08/03";
  const topUpAt = "2025-10-23T12:00:00Z";
  const settledAt = "2025-10-24T12:00:00Z";
  const reversedAt = "2025-10-25T12:00:00Z";
  await client.connect();
  try {
    const customer = await reportCustomer(client, customerTelegramId);
    const orderId = await reportDepositOrder(client, customer, orderReference);
    const topUp = await approveReportCheckout(
      state,
      customerTelegramId,
      "pay:top_up:100",
      "credit-refund-top-up-111203",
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
      "credit-refund-deposit-111203",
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

    const declinePath = `/admin/orders/order/${orderId}/decline/`;
    const declinePage = await fetchAdminPage(state, declinePath, session);
    const declined = await postAdminForm(state, declinePath, session, declinePage, {
      expected_version: "1",
      correlation_key: "credit-refund-decline-111203",
      reason: "Declined for Wallet credit reporting test",
    });
    expect(declined.status, declined.html.slice(0, 500)).toBe(302);
    const { rows: [work] } = await client.query<{ id: string }>(
      "SELECT id FROM outbox_outboxwork WHERE effect_key = $1",
      [effectKey],
    );
    await client.query(
      "UPDATE outbox_outboxwork SET next_retry_at = '2000-01-01T00:00:00Z' WHERE id = $1",
      [work.id],
    );
    expect(
      (
        await fetch(`${state.telegramApiBaseUrl}/__control/telegram`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ mode: "success", sendDelayMs: 0 }),
        })
      ).ok,
    ).toBe(true);
    const worker = await runOutbox(["worker", "--work-id", work.id]);
    expect(worker.code, worker.stderr).toBe(0);
    expect(JSON.parse(worker.stdout).status).toBe("completed");
    const { rows: portions } = await client.query<{ status: string }>(
      "SELECT status FROM outbox_refundportion WHERE work_id = $1",
      [work.id],
    );
    expect(portions).toEqual([
      { status: "completed" },
      { status: "completed" },
    ]);
    await client.query(
      "UPDATE wallet_walletledgerentry SET created_at = $2 WHERE customer_id = $1 AND allocation_id IS NOT NULL AND amount > 0",
      [customer, reversedAt],
    );
    await client.query(
      "UPDATE outbox_refundportion SET updated_at = $2 WHERE work_id = $1",
      [work.id, reversedAt],
    );

    const receipts = await fetchAdminPage(
      state,
      externalStarsRange(firstDate, thirdDate),
      session,
    );
    expect(receipts.status, receipts.html.slice(0, 500)).toBe(200);
    expect(receipts.html).toMatch(/<dd id="net-stars">100<\/dd>/);

    const settled = await fetchAdminPage(
      state,
      settledValueRange(firstDate, thirdDate),
      session,
    );
    expect(settled.status, settled.html.slice(0, 500)).toBe(200);
    expect(settled.html).toMatch(/<dd id="net-settled">0<\/dd>/);
    expect(settled.html).toMatch(/<dd id="purpose-deposit-net">0<\/dd>/);

    const credit = await fetchAdminPage(
      state,
      walletCreditRange(firstDate, thirdDate),
      session,
    );
    expect(credit.status, credit.html.slice(0, 500)).toBe(200);
    expect(credit.html).toMatch(/<dd id="outstanding-credit">100<\/dd>/);
    const { rows: [grant] } = await client.query<{ id: string }>(
      "SELECT id FROM wallet_walletgrant WHERE customer_id = $1",
      [customer],
    );
    expect(credit.html).toMatch(
      new RegExp(`<section id="grant-${grant.id}"[^>]*data-offering-scope="shop-wide"`),
    );
    expect(credit.html).toMatch(
      new RegExp(`<span id="grant-${grant.id}-scope">Shop-wide</span>`),
    );
    expect(credit.html).toMatch(
      new RegExp(`<span id="grant-${grant.id}-outstanding">100</span>`),
    );
    const { rows: [reversal] } = await client.query<{ id: string }>(
      "SELECT id FROM wallet_walletledgerentry WHERE customer_id = $1 AND allocation_id IS NOT NULL AND amount > 0",
      [customer],
    );
    expect(credit.html).toContain(
      `/admin/wallet/walletledgerentry/${reversal.id}/change/`,
    );
  } finally {
    await client.end();
  }
}, 30_000);
