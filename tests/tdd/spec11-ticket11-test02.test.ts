import pg from "pg";
import { expect, test } from "vitest";
import { createManagerSession, fetchAdminPage } from "../harness/admin";
import {
  reportCustomer,
  reportDepositOrder,
  settledValueRange,
} from "../harness/reports";
import { readHarnessState } from "../harness/state";

test("Wallet-funded Final Payment and paid Revision fee appear under their own purposes and sources", async () => {
  const state = readHarnessState();
  const session = await createManagerSession("manager-111102");
  const client = new pg.Client({
    ...state.database,
    database: state.database.name,
  });
  const customerTelegramId = 111102;
  const reportDate = "1404/08/02";
  const settledAt = "2025-10-24T12:00:00Z";
  await client.connect();
  try {
    const customer = await reportCustomer(client, customerTelegramId);
    await reportDepositOrder(client, customer, "settled-final-111102");
    const revisionOrder = await reportDepositOrder(
      client,
      customer,
      "settled-revision-111102",
    );
    const finalGrant = (
      await client.query<{ id: string }>(
        `INSERT INTO wallet_walletgrant
           (customer_id, source_reference, amount, offering_scope, created_at)
         VALUES ($1, 'final-grant-111102', 425, '[]', $2) RETURNING id`,
        [customer, settledAt],
      )
    ).rows[0].id;
    await client.query(
      `INSERT INTO wallet_walletledgerentry
         (customer_id, grant_id, allocation_id, amount, created_at)
       VALUES ($1, $2, NULL, 425, $3)`,
      [customer, finalGrant, settledAt],
    );
    const finalAttempt = (
      await client.query<{ id: string }>(
        `INSERT INTO payments_paymentattempt
           (customer_id, purpose, reference, amount_due, credit_applied,
            external_amount, currency, status, expires_at, updated_at,
            approval_identity, approval_delivery, release_document_reference)
         VALUES ($1, 'final_payment', 'final-attempt-111102', 425, 425, 0,
                 'XTR', 'settled', $2, $2, '', '', '')
         RETURNING id`,
        [customer, settledAt],
      )
    ).rows[0].id;
    const finalAllocation = (
      await client.query<{ id: string }>(
        `INSERT INTO wallet_walletallocation
           (grant_id, attempt_reference, amount, status, created_at)
         VALUES ($1, 'final-attempt-111102', 425, 'spent', $2) RETURNING id`,
        [finalGrant, settledAt],
      )
    ).rows[0].id;
    const spendEntry = (
      await client.query<{ id: string }>(
        `INSERT INTO wallet_walletledgerentry
           (customer_id, grant_id, allocation_id, amount, created_at)
         VALUES ($1, $2, $3, -425, $4) RETURNING id`,
        [customer, finalGrant, finalAllocation, settledAt],
      )
    ).rows[0].id;

    const revision = (
      await client.query<{ id: string }>(
        `INSERT INTO revisions_revision
           (order_id, reference, fee, status, fee_settled_at, version,
            submitted_at, eligibility, request_text, created_at)
         VALUES ($1, 'settled-rev-111102', 100, 'awaiting_confirmation', $2,
                 1, $2, 'paid', 'Paid revision', $2) RETURNING id`,
        [revisionOrder, settledAt],
      )
    ).rows[0].id;
    const revisionAttempt = (
      await client.query<{ id: string }>(
        `INSERT INTO payments_paymentattempt
           (customer_id, purpose, revision_id, reference, invoice_payload,
            amount_due, credit_applied, external_amount, currency, status,
            expires_at, updated_at, approval_identity, approval_delivery,
            release_document_reference)
         VALUES ($1, 'revision_fee', $2, 'rev-attempt-111102',
                 'rev-payload-111102', 100, 0, 100, 'XTR', 'settled', $3, $3,
                 '', '', '')
         RETURNING id`,
        [customer, revision, settledAt],
      )
    ).rows[0].id;
    const revisionReceipt = (
      await client.query<{ id: string }>(
        `INSERT INTO payments_paymentreceipt
           (customer_id, attempt_id, purpose, currency, amount,
            credit_applied, invoice_payload, telegram_payment_charge_id,
            provider_payment_charge_id, evidence, created_at)
         VALUES ($1, $2, 'revision_fee', 'XTR', 100, 0,
                 'rev-payload-111102', 'rev-charge-111102', '', '{}', $3)
         RETURNING id`,
        [customer, revisionAttempt, settledAt],
      )
    ).rows[0].id;

    const unpaidRevisionOrder = await reportDepositOrder(
      client,
      customer,
      "unpaid-revision-order-111102",
    );
    const unpaidRevision = (
      await client.query<{ id: string }>(
        `INSERT INTO revisions_revision
           (order_id, reference, fee, status, fee_settled_at, version,
            submitted_at, eligibility, request_text, created_at)
         VALUES ($1, 'unpaid-rev-111102', 100, 'awaiting_fee', NULL, 1, $2,
                 'paid', 'Unpaid revision', $2) RETURNING id`,
        [unpaidRevisionOrder, settledAt],
      )
    ).rows[0].id;
    await client.query(
      `INSERT INTO payments_paymentattempt
         (customer_id, purpose, revision_id, reference, invoice_payload,
          amount_due, credit_applied, external_amount, currency, status,
          approved_at, expires_at, updated_at, approval_identity,
          approval_delivery, release_document_reference)
       VALUES ($1, 'revision_fee', $2, 'unpaid-rev-attempt-111102',
               'unpaid-rev-payload-111102', 100, 0, 100, 'XTR', 'active',
               $3, $3, $3, 'query:unpaid-111102', 'pending', '')`,
      [customer, unpaidRevision, settledAt],
    );
    const reservedGrant = (
      await client.query<{ id: string }>(
        `INSERT INTO wallet_walletgrant
           (customer_id, source_reference, amount, offering_scope, created_at)
         VALUES ($1, 'reserved-grant-111102', 50, '[]', $2) RETURNING id`,
        [customer, settledAt],
      )
    ).rows[0].id;
    await client.query(
      `INSERT INTO wallet_walletledgerentry
         (customer_id, grant_id, allocation_id, amount, created_at)
       VALUES ($1, $2, NULL, 50, $3)`,
      [customer, reservedGrant, settledAt],
    );
    await client.query(
      `INSERT INTO wallet_walletallocation
         (grant_id, attempt_reference, amount, status, created_at)
       VALUES ($1, 'reserved-attempt-111102', 50, 'allocated', $2)`,
      [reservedGrant, settledAt],
    );
    const otherCustomer = await reportCustomer(client, 111112);
    const approvalOrder = await reportDepositOrder(
      client,
      otherCustomer,
      "approval-order-111102",
    );
    await client.query(
      `INSERT INTO payments_paymentattempt
         (customer_id, obligation_id, purpose, reference, invoice_payload,
          amount_due, credit_applied, external_amount, currency, status,
          approved_at, expires_at, updated_at, approval_identity,
          approval_delivery, release_document_reference)
       VALUES ($1,
               (SELECT id FROM payments_paymentobligation
                WHERE quote_id = (SELECT id FROM quotes_quote WHERE order_id = $2)
                  AND kind = 'deposit'),
               'deposit', 'approval-attempt-111102', 'approval-payload-111102',
               425, 0, 425, 'XTR', 'active', $3, $3, $3,
               'query:approval-111102', 'pending', '')`,
      [otherCustomer, approvalOrder, settledAt],
    );

    const page = await fetchAdminPage(
      state,
      settledValueRange(reportDate),
      session,
    );
    expect(page.status, page.html.slice(0, 500)).toBe(200);
    expect(page.html).toMatch(/<dd id="net-settled">525<\/dd>/);
    expect(page.html).toMatch(/<dd id="purpose-deposit-net">0<\/dd>/);
    expect(page.html).toMatch(/<dd id="purpose-final_payment-net">425<\/dd>/);
    expect(page.html).toMatch(
      /<dd id="source-final_payment-wallet-net">425<\/dd>/,
    );
    expect(page.html).toMatch(
      /<dd id="source-final_payment-external-net">0<\/dd>/,
    );
    expect(page.html).toMatch(/<dd id="purpose-revision_fee-net">100<\/dd>/);
    expect(page.html).toMatch(
      /<dd id="source-revision_fee-wallet-net">0<\/dd>/,
    );
    expect(page.html).toMatch(
      /<dd id="source-revision_fee-external-net">100<\/dd>/,
    );
    expect(page.html.match(/<li data-purpose="/g)?.length ?? 0).toBe(2);
    expect(page.html).toContain(
      `/admin/wallet/walletledgerentry/${spendEntry}/change/`,
    );
    expect(page.html).toContain(
      `/admin/payments/paymentreceipt/${revisionReceipt}/change/`,
    );
  } finally {
    await client.end();
  }
}, 30_000);
