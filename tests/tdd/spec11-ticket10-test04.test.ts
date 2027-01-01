import pg from "pg";
import { expect, test } from "vitest";
import { createManagerSession, fetchAdminPage, postAdminForm } from "../harness/admin";
import { runOutbox } from "../harness/outbox";
import {
  approveReportCheckout,
  dateReportReceipts,
  deleteReportRefundWork,
  externalStarsRange,
  reportCustomer,
  reportDepositOrder,
} from "../harness/reports";
import { readHarnessState } from "../harness/state";

test("External refunds reduce net Stars once in the Tehran range where they complete", async () => {
  const state = readHarnessState();
  const session = await createManagerSession("manager-111004");
  const client = new pg.Client({ ...state.database, database: state.database.name });
  const customerTelegramId = 111004;
  const receiptDate = "1404/03/01";
  const refundDate = "1404/03/02";
  const receivedAt = "2025-05-22T12:00:00Z";
  const completedAt = "2025-05-22T20:30:00Z";
  const orderReference = "report-order-111004";
  const effectKey = `refund:${orderReference}:v2`;
  const correlationKey = "refund-report-decline";

  async function expectNet(start: string, end: string, expected: number) {
    const page = await fetchAdminPage(state, externalStarsRange(start, end), session);
    expect(page.status).toBe(200);
    expect(page.html.match(/<dd id="net-stars">(-?\d+)<\/dd>/)?.[1]).toBe(String(expected));
  }

  await client.connect();
  try {
    const customer = await reportCustomer(client, customerTelegramId);
    const orderId = await reportDepositOrder(client, customer, orderReference);
    const topUp = await approveReportCheckout(
      state, customerTelegramId, "pay:top_up:100", "refund-report-top-up", 100,
    );
    await topUp();
    const deposit = await approveReportCheckout(
      state, customerTelegramId, `pay:deposit:${orderReference}`, "refund-report-deposit", 325,
    );
    await deposit();
    await dateReportReceipts(client, customer, receivedAt);

    const declinePath = `/admin/orders/order/${orderId}/decline/`;
    const declinePage = await fetchAdminPage(state, declinePath, session);
    const declined = await postAdminForm(state, declinePath, session, declinePage, {
      expected_version: "1",
      correlation_key: correlationKey,
      reason: "Declined after review",
    });
    expect(declined.status, declined.html.slice(0, 500)).toBe(302);
    const { rows: [work] } = await client.query<{ id: string; status: string }>(
      "SELECT id, status FROM outbox_outboxwork WHERE effect_key = $1",
      [effectKey],
    );
    expect(work.status).toBe("pending");
    await expectNet(receiptDate, refundDate, 425);

    const telegram = await fetch(`${state.telegramApiBaseUrl}/__control/telegram`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode: "success", sendDelayMs: 0 }),
    });
    expect(telegram.ok).toBe(true);
    for (let run = 0; run < 2; run++) {
      const result = await runOutbox(["worker", "--work-id", work.id]);
      expect(result.code, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout).status).toBe("completed");
    }
    expect((await client.query(
      "SELECT amount, status FROM outbox_refundportion WHERE work_id = $1 ORDER BY amount",
      [work.id],
    )).rows).toEqual([
      { amount: 100, status: "completed" },
      { amount: 325, status: "completed" },
    ]);
    // Place the completed evidence at Tehran midnight independently of the run date.
    await client.query("UPDATE outbox_refundportion SET updated_at = $2 WHERE work_id = $1", [
      work.id, completedAt,
    ]);

    await expectNet(receiptDate, receiptDate, 425);
    await expectNet(refundDate, refundDate, -325);
    await expectNet(receiptDate, refundDate, 100);
  } finally {
    try {
      await deleteReportRefundWork(client, effectKey);
      await client.query("DELETE FROM audit_manageraction WHERE correlation_key = $1", [correlationKey]);
    } finally {
      await client.end();
    }
  }
}, 30_000);
