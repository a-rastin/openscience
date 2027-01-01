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
  walletCreditPath,
  walletCreditRange,
} from "../harness/reports";
import { readHarnessState } from "../harness/state";

test("Reopened earlier cutoffs keep original totals after refund and later spending while the credit report stays read-only", async () => {
  const state = readHarnessState();
  const session = await createManagerSession("manager-111204");
  const client = new pg.Client({
    ...state.database,
    database: state.database.name,
  });
  const customerTelegramId = 111204;
  const orderReference = "credit-history-111204";
  const effectKey = `refund:${orderReference}:v2`;
  const firstDate = "1404/08/01";
  const secondDate = "1404/08/02";
  const thirdDate = "1404/08/03";
  const fourthDate = "1404/08/04";
  const fifthDate = "1404/08/05";
  const topUpAt = "2025-10-23T12:00:00Z";
  const settledAt = "2025-10-24T12:00:00Z";
  const reversedAt = "2025-10-25T12:00:00Z";
  const laterAt = "2025-10-26T12:00:00Z";
  const laterSpendAt = "2025-10-27T12:00:00Z";

  async function totals(start: string, end: string) {
    const receipts = await fetchAdminPage(
      state,
      externalStarsRange(start, end),
      session,
    );
    const settled = await fetchAdminPage(
      state,
      settledValueRange(start, end),
      session,
    );
    const credit = await fetchAdminPage(
      state,
      walletCreditRange(start, end),
      session,
    );
    expect(receipts.status, receipts.html.slice(0, 500)).toBe(200);
    expect(settled.status, settled.html.slice(0, 500)).toBe(200);
    expect(credit.status, credit.html.slice(0, 500)).toBe(200);
    const value = (html: string, id: string) =>
      Number(html.match(new RegExp(`<dd id="${id}">(-?\\d+)</dd>`))?.[1]);
    return {
      receipts: value(receipts.html, "net-stars"),
      settled: value(settled.html, "net-settled"),
      deposit: value(settled.html, "purpose-deposit-net"),
      credit: value(credit.html, "outstanding-credit"),
      creditHtml: credit.html,
    };
  }

  await client.connect();
  try {
    const customer = await reportCustomer(client, customerTelegramId);
    const orderId = await reportDepositOrder(client, customer, orderReference);
    const topUp = await approveReportCheckout(
      state,
      customerTelegramId,
      "pay:top_up:100",
      "credit-history-top-up-111204",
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
      "credit-history-deposit-111204",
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
      correlation_key: "credit-history-decline-111204",
      reason: "Declined for historical credit report test",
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
    await client.query(
      "UPDATE wallet_walletledgerentry SET created_at = $2 WHERE customer_id = $1 AND allocation_id IS NOT NULL AND amount > 0",
      [customer, reversedAt],
    );
    await client.query(
      "UPDATE outbox_refundportion SET updated_at = $2 WHERE work_id = $1",
      [work.id, reversedAt],
    );

    const first = await totals(firstDate, firstDate);
    expect({
      receipts: first.receipts,
      settled: first.settled,
      credit: first.credit,
    }).toEqual({ receipts: 100, settled: 0, credit: 100 });
    const second = await totals(firstDate, secondDate);
    expect({
      receipts: second.receipts,
      settled: second.settled,
      credit: second.credit,
    }).toEqual({ receipts: 425, settled: 425, credit: 0 });
    const full = await totals(firstDate, thirdDate);
    expect({
      receipts: full.receipts,
      settled: full.settled,
      deposit: full.deposit,
      credit: full.credit,
    }).toEqual({ receipts: 100, settled: 0, deposit: 0, credit: 100 });

    const laterGrant = (
      await client.query<{ id: string }>(
        `INSERT INTO wallet_walletgrant
           (customer_id, source_reference, amount, offering_scope, created_at)
         VALUES ($1, 'later-grant-111204', 50, '[]', $2) RETURNING id`,
        [customer, laterAt],
      )
    ).rows[0].id;
    await client.query(
      `INSERT INTO wallet_walletledgerentry
         (customer_id, grant_id, allocation_id, amount, created_at)
       VALUES ($1, $2, NULL, 50, $3)`,
      [customer, laterGrant, laterAt],
    );
    const laterAllocation = (
      await client.query<{ id: string }>(
        `INSERT INTO wallet_walletallocation
           (grant_id, attempt_reference, amount, status, created_at)
         VALUES ($1, 'later-attempt-111204', 25, 'spent', $2) RETURNING id`,
        [laterGrant, laterSpendAt],
      )
    ).rows[0].id;
    await client.query(
      `INSERT INTO wallet_walletledgerentry
         (customer_id, grant_id, allocation_id, amount, created_at)
       VALUES ($1, $2, $3, -25, $4)`,
      [customer, laterGrant, laterAllocation, laterSpendAt],
    );

    const reopenedFirst = await totals(firstDate, firstDate);
    expect(reopenedFirst.credit).toBe(100);
    const reopenedSecond = await totals(firstDate, secondDate);
    expect(reopenedSecond.credit).toBe(0);
    const reopenedFull = await totals(firstDate, thirdDate);
    expect(reopenedFull.credit).toBe(100);
    const extended = await totals(firstDate, fifthDate);
    expect(extended.credit).toBe(125);

    const home = await fetchAdminPage(state, "/admin/", session);
    expect(home.status).toBe(200);
    expect(home.html).toContain(`href="${walletCreditPath}"`);
    const invalid = await fetchAdminPage(
      state,
      walletCreditRange(fourthDate, thirdDate),
      session,
    );
    expect(invalid.status).toBe(400);
    expect(invalid.html).not.toContain('id="outstanding-credit"');
    expect(
      (
        await postAdminForm(state, walletCreditPath, session, extended.creditHtml, {
          outstanding_credit: "9999",
        })
      ).status,
    ).toBe(405);
    const anonymous = await fetchAdminPage(state, walletCreditPath);
    expect(anonymous.status).toBe(302);
    expect(anonymous.location).toContain("/admin/login/");
  } finally {
    await client.end();
  }
}, 30_000);
