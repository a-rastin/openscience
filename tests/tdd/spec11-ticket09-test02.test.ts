import pg from "pg";
import { expect, test } from "vitest";
import {
  createManagerSession,
  fetchAdminPage,
} from "../harness/admin";
import { readHarnessState } from "../harness/state";

test("Outstanding amounts separate purposes, show applied credit and remaining Stars, and omit settled amounts", async () => {
  const state = readHarnessState();
  const setClock = (now: unknown) =>
    fetch(`${state.telegramApiBaseUrl}/__control/clock`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ now }),
    });
  expect((await setClock("2027-01-01T10:00:00Z")).status).toBe(200);
  const session = await createManagerSession("outstanding-manager-110902");
  const client = new pg.Client({ ...state.database });
  await client.connect();
  let customerId: number | undefined;
  const orderIds: number[] = [];
  const revisionIds: number[] = [];
  const attemptIds: number[] = [];
  try {
    customerId = (
      await client.query(
        `INSERT INTO access_customer (telegram_id, display_name)
         VALUES (110902, 'Outstanding Customer 110902')
         RETURNING id::int AS id`,
      )
    ).rows[0].id as number;
    const insertOrder = async (reference: string, orderState: string) => {
      const id = (
        await client.query(
          `INSERT INTO orders_order
             (customer_id, reference, title, researcher_name, state, offering,
              intake_completed, version)
           VALUES ($1, $2, $3, 'Researcher', $4, 'thesis_proposal', TRUE, 1)
           RETURNING id::int AS id`,
          [customerId, reference, `Title ${reference}`, orderState],
        )
      ).rows[0].id as number;
      orderIds.push(id);
      return id;
    };
    const insertQuote = async (
      orderId: number,
      total: number,
      duration: number,
    ) => {
      const id = (
        await client.query(
          `INSERT INTO quotes_quote (order_id, option, total, duration)
           VALUES ($1, 'standard', $2, $3) RETURNING id::int AS id`,
          [orderId, total, duration],
        )
      ).rows[0].id as number;
      return id;
    };
    const insertObligation = async (
      quoteId: number,
      kind: string,
      amount: number,
      status: string,
    ) => {
      const id = (
        await client.query(
          `INSERT INTO payments_paymentobligation
             (quote_id, kind, amount, status, created_at)
           VALUES ($1, $2, $3, $4, now()) RETURNING id::int AS id`,
          [quoteId, kind, amount, status],
        )
      ).rows[0].id as number;
      return id;
    };
    const insertAttempt = async (
      purpose: string,
      reference: string,
      amountDue: number,
      creditApplied: number,
      externalAmount: number,
      obligationId: number | null,
      revisionId: number | null,
      attemptStatus: string,
      approvedAt: string | null,
    ) => {
      const id = (
        await client.query(
          `INSERT INTO payments_paymentattempt
             (customer_id, purpose, obligation_id, revision_id, reference,
              amount_due, credit_applied, external_amount, currency, status,
              approved_at, expires_at, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'XTR', $9, $10,
                   '2027-01-01T12:00:00Z', '2027-01-01T10:00:00Z', now())
           RETURNING id::int AS id`,
          [
            customerId,
            purpose,
            obligationId,
            revisionId,
            reference,
            amountDue,
            creditApplied,
            externalAmount,
            attemptStatus,
            approvedAt,
          ],
        )
      ).rows[0].id as number;
      attemptIds.push(id);
      return id;
    };

    const pendingOrderId = await insertOrder(
      "outstanding-pending-110902",
      "awaiting_deposit",
    );
    const pendingQuoteId = await insertQuote(pendingOrderId, 850, 3);
    const pendingDepositId = await insertObligation(
      pendingQuoteId,
      "deposit",
      425,
      "unpaid",
    );
    const pendingFinalId = await insertObligation(
      pendingQuoteId,
      "final_payment",
      425,
      "unpaid",
    );
    await insertAttempt(
      "deposit",
      "outstanding-attempt-110902",
      425,
      100,
      325,
      pendingDepositId,
      null,
      "pending",
      "2027-01-01T10:00:00Z",
    );

    const settledOrderId = await insertOrder(
      "outstanding-settled-110902",
      "accepted",
    );
    const settledQuoteId = await insertQuote(settledOrderId, 800, 4);
    const settledDepositId = await insertObligation(
      settledQuoteId,
      "deposit",
      400,
      "paid",
    );
    const settledFinalId = await insertObligation(
      settledQuoteId,
      "final_payment",
      400,
      "unpaid",
    );

    const declinedOrderId = await insertOrder(
      "outstanding-declined-110902",
      "declined",
    );
    const declinedQuoteId = await insertQuote(declinedOrderId, 700, 4);
    await insertObligation(declinedQuoteId, "deposit", 350, "refunded");
    const declinedFinalId = await insertObligation(
      declinedQuoteId,
      "final_payment",
      350,
      "unpaid",
    );

    const revisionOrderId = await insertOrder(
      "outstanding-revision-110902",
      "delivered",
    );
    await insertQuote(revisionOrderId, 600, 4);
    const revisionId = (
      await client.query(
        `INSERT INTO revisions_revision
           (order_id, reference, fee, status, fee_settled_at, version,
            submitted_at, eligibility, request_text)
         VALUES ($1, 'outstanding-rev-110902', 100, 'awaiting_fee', NULL, 1,
                 '2027-01-01T09:00:00Z', 'paid', 'Revision fee request')
         RETURNING id::int AS id`,
        [revisionOrderId],
      )
    ).rows[0].id as number;
    revisionIds.push(revisionId);
    const settledRevisionOrderId = await insertOrder(
      "outstanding-settled-revision-110902",
      "delivered",
    );
    await insertQuote(settledRevisionOrderId, 500, 4);
    const settledRevisionId = (
      await client.query(
        `INSERT INTO revisions_revision
           (order_id, reference, fee, status, fee_settled_at, version,
            submitted_at, eligibility, request_text)
         VALUES ($1, 'outstanding-settled-rev-110902', 100,
                 'awaiting_confirmation', '2027-01-01T09:30:00Z', 1,
                 '2027-01-01T09:00:00Z', 'paid', 'Settled revision request')
         RETURNING id::int AS id`,
        [settledRevisionOrderId],
      )
    ).rows[0].id as number;
    revisionIds.push(settledRevisionId);

    const page = await fetchAdminPage(state, "/admin/reports/work/", session);
    expect(page.status, page.html.slice(0, 500)).toBe(200);
    const start = page.html.indexOf('id="outstanding-amounts"');
    const section = page.html.slice(
      start,
      page.html.indexOf("</section>", start),
    );
    const rowFor = (needle: string) =>
      section.split("<tr>").find((part) => part.includes(needle)) ?? "";
    const depositRow = rowFor(
      `/admin/payments/paymentobligation/${pendingDepositId}/change/`,
    );
    expect(depositRow).toContain("Deposit");
    expect(depositRow).toContain("425 Stars");
    expect(depositRow).toContain("100 Stars");
    expect(depositRow).toContain("325 Stars");
    expect(depositRow).toContain("outstanding-pending-110902");
    expect(depositRow).toContain("Outstanding Customer 110902");
    expect(depositRow).toContain(
      `/admin/orders/order/${pendingOrderId}/change/`,
    );
    expect(rowFor(`/admin/payments/paymentobligation/${pendingFinalId}/change/`)).toContain(
      "Final Payment",
    );
    expect(
      section,
    ).not.toContain(`/admin/payments/paymentobligation/${settledDepositId}/change/`);
    expect(
      section,
    ).toContain(`/admin/payments/paymentobligation/${settledFinalId}/change/`);
    expect(section).not.toContain(
      `/admin/payments/paymentobligation/${declinedFinalId}/change/`,
    );
    const revisionRow = rowFor(
      `/admin/revisions/revision/${revisionId}/change/`,
    );
    expect(revisionRow).toContain("Revision fee");
    expect(revisionRow).toContain("100 Stars");
    expect(revisionRow).toContain("outstanding-rev-110902");
    expect(revisionRow).toContain(
      `/admin/revisions/revision/${revisionId}/change/#revision-version-1`,
    );
    expect(section).not.toContain(
      `/admin/revisions/revision/${settledRevisionId}/change/`,
    );
  } finally {
    if (attemptIds.length > 0) {
      await client
        .query("DELETE FROM payments_paymentattempt WHERE id = ANY($1)", [
          attemptIds,
        ])
        .catch(() => {});
    }
    if (revisionIds.length > 0) {
      await client
        .query("DELETE FROM revisions_revision WHERE id = ANY($1)", [
          revisionIds,
        ])
        .catch(() => {});
    }
    if (orderIds.length > 0) {
      await client
        .query(
          `DELETE FROM payments_paymentobligation
           WHERE quote_id IN (SELECT id FROM quotes_quote WHERE order_id = ANY($1))`,
          [orderIds],
        )
        .catch(() => {});
      await client
        .query("DELETE FROM quotes_quote WHERE order_id = ANY($1)", [orderIds])
        .catch(() => {});
      await client
        .query("DELETE FROM orders_order WHERE id = ANY($1)", [orderIds])
        .catch(() => {});
    }
    if (customerId !== undefined) {
      await client
        .query("DELETE FROM access_customer WHERE id = $1", [customerId])
        .catch(() => {});
    }
    await client.end();
    await setClock(null);
  }
}, 30_000);
