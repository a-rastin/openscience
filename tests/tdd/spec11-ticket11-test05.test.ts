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
  settledValuePath,
  settledValueRange,
} from "../harness/reports";
import { readHarnessState } from "../harness/state";

test("Repeated refund confirmation keeps settled totals once and the report stays read-only", async () => {
  const state = readHarnessState();
  const session = await createManagerSession("manager-111105");
  const client = new pg.Client({
    ...state.database,
    database: state.database.name,
  });
  const customerTelegramId = 111105;
  const orderReference = "settled-idempotent-111105";
  const effectKey = `refund:${orderReference}:v2`;
  const reportDate = "1404/08/07";
  const at = "2025-10-29T12:00:00Z";
  await client.connect();
  try {
    const customer = await reportCustomer(client, customerTelegramId);
    const orderId = await reportDepositOrder(client, customer, orderReference);
    const topUp = await approveReportCheckout(
      state,
      customerTelegramId,
      "pay:top_up:100",
      "idempotent-top-up-111105",
      100,
    );
    await topUp();
    const deposit = await approveReportCheckout(
      state,
      customerTelegramId,
      `pay:deposit:${orderReference}`,
      "idempotent-deposit-111105",
      325,
    );
    await deposit();
    await client.query(
      "UPDATE payments_paymentreceipt SET created_at = $2 WHERE customer_id = $1",
      [customer, at],
    );
    await client.query(
      "UPDATE wallet_walletledgerentry SET created_at = $2 WHERE customer_id = $1",
      [customer, at],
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
        correlation_key: "decline-report-111105",
        reason: "Declined for idempotent test",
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
    const { rows: portions } = await client.query<{
      portion_key: string;
    }>(
      "SELECT portion_key FROM outbox_refundportion WHERE work_id = $1 ORDER BY id",
      [work.id],
    );
    expect(portions).toHaveLength(2);
    await client.query(
      `UPDATE wallet_walletledgerentry SET created_at = $2
       WHERE customer_id = $1 AND allocation_id IS NOT NULL AND amount > 0`,
      [customer, at],
    );
    await client.query(
      "UPDATE outbox_refundportion SET updated_at = $2 WHERE work_id = $1",
      [work.id, at],
    );

    const before = await fetchAdminPage(
      state,
      settledValueRange(reportDate),
      session,
    );
    expect(before.status, before.html.slice(0, 500)).toBe(200);
    expect(before.html).toMatch(/<dd id="net-settled">0<\/dd>/);
    const entryCount = before.html.match(/<li data-purpose="/g)?.length ?? 0;
    expect(entryCount).toBe(4);

    for (const portion of portions) {
      const repeated = await runOutbox([
        "refund-evidence",
        "--work-id",
        work.id,
        "--portion-key",
        portion.portion_key,
        "--outcome",
        "completed",
        "--evidence",
        '{"state":"repeated_confirmation"}',
      ]);
      expect(repeated.code, repeated.stderr).toBe(0);
      expect(JSON.parse(repeated.stdout).status).toBe("completed");
    }

    const after = await fetchAdminPage(
      state,
      settledValueRange(reportDate),
      session,
    );
    expect(after.status, after.html.slice(0, 500)).toBe(200);
    expect(after.html).toMatch(/<dd id="net-settled">0<\/dd>/);
    expect(after.html.match(/<li data-purpose="/g)?.length ?? 0).toBe(
      entryCount,
    );
    const later = await fetchAdminPage(
      state,
      settledValueRange("1404/08/08"),
      session,
    );
    expect(later.status, later.html.slice(0, 500)).toBe(200);
    expect(later.html).toMatch(/<dd id="net-settled">0<\/dd>/);
    expect(later.html.match(/<li data-purpose="/g)?.length ?? 0).toBe(0);

    const home = await fetchAdminPage(state, "/admin/", session);
    expect(home.status).toBe(200);
    expect(home.html).toContain(`href="${settledValuePath}"`);
    const invalid = await fetchAdminPage(
      state,
      settledValueRange("1404/08/08", "1404/08/07"),
      session,
    );
    expect(invalid.status).toBe(400);
    expect(invalid.html).not.toContain('id="net-settled"');
    expect(
      (await postAdminForm(state, settledValuePath, session, before, {
        net_settled: "9999",
      })).status,
    ).toBe(405);
    const anonymous = await fetchAdminPage(state, settledValuePath);
    expect(anonymous.status).toBe(302);
    expect(anonymous.location).toContain("/admin/login/");
  } finally {
    await client.end();
  }
}, 30_000);
