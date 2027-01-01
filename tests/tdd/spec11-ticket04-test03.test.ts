import pg from "pg";
import { expect, test } from "vitest";
import {
  createManagerSession,
  fetchAdminPage,
  postAdminForm,
} from "../harness/admin";
import { readHarnessState } from "../harness/state";

test("Order decisions accept with deadline, reject stale review with latest version and show source-matched refund progress", async () => {
  const state = readHarnessState();
  const setClock = (now: unknown) =>
    fetch(`${state.telegramApiBaseUrl}/__control/clock`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ now }),
    });
  expect((await setClock("2027-01-01T10:00:00Z")).status).toBe(200);
  const session = await createManagerSession("order-decision-manager-110403");
  const client = new pg.Client({ ...state.database });
  await client.connect();
  let customerId: number | undefined;
  const orderIds: number[] = [];
  try {
    customerId = (
      await client.query(
        `INSERT INTO access_customer (telegram_id, display_name)
         VALUES (110403, 'Decision Customer 110403') RETURNING id::int AS id`,
      )
    ).rows[0].id as number;
    const reviewOrderId = (
      await client.query(
        `INSERT INTO orders_order
           (customer_id, reference, title, researcher_name, state, offering,
            intake_completed, version)
         VALUES ($1, 'decision-review-110403', 'Original review title 110403',
                 'Researcher', 'awaiting_review', 'thesis_proposal', TRUE, 1)
         RETURNING id::int AS id`,
        [customerId],
      )
    ).rows[0].id as number;
    orderIds.push(reviewOrderId);
    const reviewQuoteId = (
      await client.query(
        `INSERT INTO quotes_quote (order_id, option, total, duration)
         VALUES ($1, 'rush', 850, 3) RETURNING id::int AS id`,
        [reviewOrderId],
      )
    ).rows[0].id as number;
    await client.query(
      `INSERT INTO payments_paymentobligation (quote_id, kind, amount, status, created_at)
       VALUES ($1, 'deposit', 425, 'paid', now()),
              ($1, 'final_payment', 425, 'unpaid', now())`,
      [reviewQuoteId],
    );
    const reviewDetail = await fetchAdminPage(
      state,
      `/admin/orders/order/${reviewOrderId}/change/`,
      session,
    );
    expect(reviewDetail.status).toBe(200);
    const acceptPath = `/admin/orders/order/${reviewOrderId}/accept/`;
    expect(reviewDetail.html).toContain(acceptPath);

    await client.query(
      `UPDATE orders_order
       SET title = 'Concurrent edited title 110403', version = 2
       WHERE id = $1`,
      [reviewOrderId],
    );
    const acceptPage = await fetchAdminPage(state, acceptPath, session);
    expect(acceptPage.status).toBe(200);
    const stale = await postAdminForm(state, acceptPath, session, acceptPage, {
      expected_version: "1",
      correlation_key: "decision-stale-110403",
      reason: "Review",
    });
    expect(stale.status).toBe(409);
    expect(stale.html).toContain("Latest version is 2");
    expect(stale.html).toContain("Concurrent edited title 110403");
    expect(stale.html).toContain('value="2"');
    const afterStale = await client.query(
      "SELECT state, version FROM orders_order WHERE id = $1",
      [reviewOrderId],
    );
    expect(afterStale.rows[0]).toEqual({
      state: "awaiting_review",
      version: 2,
    });

    const accepted = await postAdminForm(state, acceptPath, session, acceptPage, {
      expected_version: "2",
      correlation_key: "decision-accept-110403",
      reason: "Reviewed",
    });
    expect(accepted.status, accepted.html.slice(0, 500)).toBe(302);
    const stored = await client.query(
      "SELECT state, version, accepted_at, due_at FROM orders_order WHERE id = $1",
      [reviewOrderId],
    );
    expect(stored.rows[0]).toEqual({
      state: "accepted",
      version: 3,
      accepted_at: new Date("2027-01-01T10:00:00Z"),
      due_at: new Date("2027-01-04T10:00:00Z"),
    });
    const deadline =
      "\u06f1\u06f4\u06f0\u06f5/\u06f1\u06f0/\u06f1\u06f4 \u06f1\u06f3:\u06f3\u06f0";
    const acceptedDetail = await fetchAdminPage(
      state,
      `/admin/orders/order/${reviewOrderId}/change/`,
      session,
    );
    expect(acceptedDetail.html).toContain("Delivery deadline");
    expect(acceptedDetail.html).toContain(deadline);

    const declineOrderId = (
      await client.query(
        `INSERT INTO orders_order
           (customer_id, reference, title, researcher_name, state, offering,
            intake_completed, version)
         VALUES ($1, 'decision-decline-110403', 'Decline title 110403',
                 'Researcher', 'awaiting_review', 'thesis', TRUE, 1)
         RETURNING id::int AS id`,
        [customerId],
      )
    ).rows[0].id as number;
    orderIds.push(declineOrderId);
    const declineQuoteId = (
      await client.query(
        `INSERT INTO quotes_quote (order_id, option, total, duration)
         VALUES ($1, 'standard', 850, 21) RETURNING id::int AS id`,
        [declineOrderId],
      )
    ).rows[0].id as number;
    const depositId = (
      await client.query(
        `INSERT INTO payments_paymentobligation (quote_id, kind, amount, status, created_at)
         VALUES ($1, 'deposit', 425, 'paid', now()) RETURNING id::int AS id`,
        [declineQuoteId],
      )
    ).rows[0].id as number;
    const attemptId = (
      await client.query(
        `INSERT INTO payments_paymentattempt
           (customer_id, purpose, obligation_id, reference, amount_due,
            credit_applied, external_amount, currency, status, expires_at,
            created_at, updated_at)
         VALUES ($1, 'deposit', $2, 'decision-attempt-110403', 425, 100, 325,
                 'XTR', 'settled', now() + interval '30 minutes', now(), now())
         RETURNING id::int AS id`,
        [customerId, depositId],
      )
    ).rows[0].id as number;
    const receiptId = (
      await client.query(
        `INSERT INTO payments_paymentreceipt
           (customer_id, obligation_id, attempt_id, purpose, currency, amount,
            credit_applied, invoice_payload, telegram_payment_charge_id,
            provider_payment_charge_id, evidence, created_at)
         VALUES ($1, $2, $3, 'deposit', 'XTR', 325, 100,
                 'decision-payload-110403', 'decision-charge-110403', '',
                 '{}'::jsonb, now())
         RETURNING id::int AS id`,
        [customerId, depositId, attemptId],
      )
    ).rows[0].id as number;
    const grantId = (
      await client.query(
        `INSERT INTO wallet_walletgrant
           (customer_id, source_reference, amount, offering_scope, created_at)
         VALUES ($1, 'discount:decision-110403', 100, '["thesis"]', now())
         RETURNING id::int AS id`,
        [customerId],
      )
    ).rows[0].id as number;
    await client.query(
      `INSERT INTO wallet_walletledgerentry (customer_id, grant_id, amount, created_at)
       VALUES ($1, $2, 100, now())`,
      [customerId, grantId],
    );
    const allocationId = (
      await client.query(
        `INSERT INTO wallet_walletallocation
           (grant_id, attempt_reference, amount, status, created_at, updated_at)
         VALUES ($1, 'decision-attempt-110403', 100, 'spent', now(), now())
         RETURNING id::int AS id`,
        [grantId],
      )
    ).rows[0].id as number;
    await client.query(
      `INSERT INTO wallet_walletledgerentry
         (customer_id, grant_id, allocation_id, amount, created_at)
       VALUES ($1, $2, $3, -100, now())`,
      [customerId, grantId, allocationId],
    );

    const declineDetail = await fetchAdminPage(
      state,
      `/admin/orders/order/${declineOrderId}/change/`,
      session,
    );
    const declinePath = `/admin/orders/order/${declineOrderId}/decline/`;
    expect(declineDetail.html).toContain(declinePath);
    const declinePage = await fetchAdminPage(state, declinePath, session);
    expect(declinePage.status).toBe(200);
    const declined = await postAdminForm(state, declinePath, session, declinePage, {
      expected_version: "1",
      correlation_key: "decision-decline-key-110403",
      reason: "Declined after review",
    });
    expect(declined.status, declined.html.slice(0, 500)).toBe(302);
    const declinedDetail = await fetchAdminPage(
      state,
      `/admin/orders/order/${declineOrderId}/change/`,
      session,
    );
    expect(declinedDetail.status).toBe(200);
    expect(declinedDetail.html).toContain("Refund progress");
    expect(declinedDetail.html).toContain("425 Stars remaining");
    expect(declinedDetail.html).toContain(
      `Wallet allocation #${allocationId}`,
    );
    expect(declinedDetail.html).toContain("100 Stars pending");
    expect(declinedDetail.html).toContain(`Telegram receipt #${receiptId}`);
    expect(declinedDetail.html).toContain("325 Stars pending");
    expect(declinedDetail.html).toContain("decision-charge-110403");
    expect(declinedDetail.html).not.toContain("decision-payload-110403");
  } finally {
    await client
      .query(
        `DELETE FROM audit_manageraction
         WHERE correlation_key IN (
           'decision-stale-110403',
           'decision-accept-110403',
           'decision-decline-key-110403'
         )`,
      )
      .catch(() => {});
    if (orderIds.length > 0) {
      const references = (
        await client
          .query(
            "SELECT reference FROM orders_order WHERE id = ANY($1)",
            [orderIds],
          )
          .catch(() => ({ rows: [] as Array<{ reference: string }> }))
      ).rows.map((row) => row.reference);
      if (references.length > 0) {
        await client
          .query(
            `DELETE FROM outbox_refundportion
             WHERE work_id IN (
               SELECT id FROM outbox_outboxwork
               WHERE payload->>'order_reference' = ANY($1)
             )`,
            [references],
          )
          .catch(() => {});
        await client
          .query(
            `DELETE FROM outbox_outboxwork
             WHERE payload->>'order_reference' = ANY($1)`,
            [references],
          )
          .catch(() => {});
      }
      await client
        .query(
          `DELETE FROM payments_paymentreceipt
           WHERE obligation_id IN (
             SELECT id FROM payments_paymentobligation
             WHERE quote_id IN (
               SELECT id FROM quotes_quote WHERE order_id = ANY($1)
             )
           )`,
          [orderIds],
        )
        .catch(() => {});
      await client
        .query(
          `DELETE FROM payments_paymentattempt
           WHERE obligation_id IN (
             SELECT id FROM payments_paymentobligation
             WHERE quote_id IN (
               SELECT id FROM quotes_quote WHERE order_id = ANY($1)
             )
           )`,
          [orderIds],
        )
        .catch(() => {});
      if (customerId !== undefined) {
        await client
          .query("DELETE FROM wallet_walletledgerentry WHERE customer_id = $1", [
            customerId,
          ])
          .catch(() => {});
        await client
          .query(
            `DELETE FROM wallet_walletallocation
             WHERE grant_id IN (
               SELECT id FROM wallet_walletgrant WHERE customer_id = $1
             )`,
            [customerId],
          )
          .catch(() => {});
        await client
          .query("DELETE FROM wallet_walletgrant WHERE customer_id = $1", [
            customerId,
          ])
          .catch(() => {});
      }
      await client
        .query(
          `DELETE FROM payments_paymentobligation
           WHERE quote_id IN (
             SELECT id FROM quotes_quote WHERE order_id = ANY($1)
           )`,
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
}, 60_000);
