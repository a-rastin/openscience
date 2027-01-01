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
  reportCustomer,
  reportDepositOrder,
  settledValueRange,
} from "../harness/reports";
import { readHarnessState } from "../harness/state";

test("Completed Wallet and external reversals reduce their original Deposit purpose and source in occurrence periods", async () => {
  const state = readHarnessState();
  const session = await createManagerSession("manager-111103");
  const client = new pg.Client({
    ...state.database,
    database: state.database.name,
  });
  const customerTelegramId = 111103;
  const orderReference = "settled-reversal-111103";
  const effectKey = `refund:${orderReference}:v2`;
  const settledAt = "2025-10-25T12:00:00Z";
  const reversalAt = "2025-10-26T12:00:00Z";
  const externalAt = "2025-10-27T12:00:00Z";
  await client.connect();
  try {
    const customer = await reportCustomer(client, customerTelegramId);
    const orderId = await reportDepositOrder(client, customer, orderReference);
    const topUp = await approveReportCheckout(
      state,
      customerTelegramId,
      "pay:top_up:100",
      "reversal-top-up-111103",
      100,
    );
    await topUp();
    const deposit = await approveReportCheckout(
      state,
      customerTelegramId,
      `pay:deposit:${orderReference}`,
      "reversal-deposit-111103",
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

    const declinePath = `/admin/orders/order/${orderId}/decline/`;
    const declinePage = await fetchAdminPage(state, declinePath, session);
    const declined = await postAdminForm(
      state,
      declinePath,
      session,
      declinePage,
      {
        expected_version: "1",
        correlation_key: "decline-report-111103",
        reason: "Declined for reporting test",
      },
    );
    expect(declined.status, declined.html.slice(0, 500)).toBe(302);
    const { rows: [work] } = await client.query<{ id: string }>(
      "SELECT id FROM outbox_outboxwork WHERE effect_key = $1",
      [effectKey],
    );
    await client.query(
      "UPDATE outbox_outboxwork SET next_retry_at = '2000-01-01T00:00:00Z' WHERE id = $1",
      [work.id],
    );
    const setTelegram = (mode: string) =>
      fetch(`${state.telegramApiBaseUrl}/__control/telegram`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode, sendDelayMs: 0 }),
      });
    expect((await setTelegram("server_error")).ok).toBe(true);
    const first = await runOutbox(["worker", "--work-id", work.id]);
    expect(first.code, first.stderr).toBe(0);
    expect(JSON.parse(first.stdout).status).toBe("pending");
    const { rows: reversalRows } = await client.query<{ id: string }>(
      `SELECT id FROM wallet_walletledgerentry
       WHERE customer_id = $1 AND allocation_id IS NOT NULL AND amount > 0`,
      [customer],
    );
    expect(reversalRows).toHaveLength(1);
    await client.query(
      "UPDATE wallet_walletledgerentry SET created_at = $2 WHERE id = $1",
      [reversalRows[0].id, reversalAt],
    );
    await client.query(
      `UPDATE outbox_refundportion SET updated_at = $2
       WHERE work_id = $1 AND wallet_allocation_id IS NOT NULL`,
      [work.id, reversalAt],
    );

    const values = async (start: string, end = start) => {
      const page = await fetchAdminPage(
        state,
        settledValueRange(start, end),
        session,
      );
      expect(page.status, page.html.slice(0, 500)).toBe(200);
      return page.html;
    };
    const settlement = await values("1404/08/03");
    expect(settlement).toMatch(/<dd id="purpose-deposit-net">425<\/dd>/);
    expect(settlement).toMatch(
      /<dd id="source-deposit-wallet-net">100<\/dd>/,
    );
    expect(settlement).toMatch(
      /<dd id="source-deposit-external-net">325<\/dd>/,
    );

    const pending = await values("1404/08/03", "1404/08/04");
    expect(pending).toMatch(/<dd id="purpose-deposit-net">325<\/dd>/);
    expect(pending).toMatch(/<dd id="source-deposit-wallet-net">0<\/dd>/);
    expect(pending).toMatch(
      /<dd id="source-deposit-external-net">325<\/dd>/,
    );

    const reversalDay = await values("1404/08/04");
    expect(reversalDay).toMatch(/<dd id="purpose-deposit-net">-100<\/dd>/);
    expect(reversalDay).toMatch(
      /<dd id="source-deposit-wallet-net">-100<\/dd>/,
    );
    expect(reversalDay).toMatch(
      /<dd id="source-deposit-external-net">0<\/dd>/,
    );

    await client.query(
      "UPDATE outbox_outboxwork SET next_retry_at = '2000-01-01T00:00:00Z' WHERE id = $1",
      [work.id],
    );
    expect((await setTelegram("success")).ok).toBe(true);
    const second = await runOutbox(["worker", "--work-id", work.id]);
    expect(second.code, second.stderr).toBe(0);
    expect(JSON.parse(second.stdout).status).toBe("completed");
    await client.query(
      `UPDATE outbox_refundportion SET updated_at = $2
       WHERE work_id = $1 AND wallet_allocation_id IS NULL`,
      [work.id, externalAt],
    );

    const externalDay = await values("1404/08/05");
    expect(externalDay).toMatch(/<dd id="purpose-deposit-net">-325<\/dd>/);
    expect(externalDay).toMatch(
      /<dd id="source-deposit-wallet-net">0<\/dd>/,
    );
    expect(externalDay).toMatch(
      /<dd id="source-deposit-external-net">-325<\/dd>/,
    );

    const combined = await values("1404/08/03", "1404/08/05");
    expect(combined).toMatch(/<dd id="net-settled">0<\/dd>/);
    expect(combined).toMatch(/<dd id="purpose-deposit-net">0<\/dd>/);
    expect(combined).toMatch(/<dd id="source-deposit-wallet-net">0<\/dd>/);
    expect(combined).toMatch(
      /<dd id="source-deposit-external-net">0<\/dd>/,
    );
  } finally {
    await client.end();
  }
}, 30_000);
