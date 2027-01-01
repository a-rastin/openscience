import pg from "pg";
import { expect, test } from "vitest";
import { createManagerSession, fetchAdminPage } from "../harness/admin";
import { reportCustomer, settledValueRange } from "../harness/reports";
import { readHarnessState } from "../harness/state";

test("Settled value subtotals link to signed settlements and reversals that reconcile", async () => {
  const state = readHarnessState();
  const session = await createManagerSession("manager-111104");
  const client = new pg.Client({
    ...state.database,
    database: state.database.name,
  });
  const customerTelegramId = 111104;
  const reportDate = "1404/08/06";
  const at = "2025-10-28T12:00:00Z";
  await client.connect();
  try {
    const customer = await reportCustomer(client, customerTelegramId);
    const depositGrant = (
      await client.query<{ id: string }>(
        `INSERT INTO wallet_walletgrant
           (customer_id, source_reference, amount, offering_scope, created_at)
         VALUES ($1, 'links-grant-111104', 100, '[]', $2) RETURNING id`,
        [customer, at],
      )
    ).rows[0].id;
    await client.query(
      `INSERT INTO wallet_walletledgerentry
         (customer_id, grant_id, allocation_id, amount, created_at)
       VALUES ($1, $2, NULL, 100, $3)`,
      [customer, depositGrant, at],
    );
    await client.query(
      `INSERT INTO payments_paymentattempt
         (customer_id, purpose, reference, amount_due, credit_applied,
          external_amount, currency, status, expires_at, updated_at,
          approval_identity, approval_delivery, release_document_reference)
       VALUES ($1, 'deposit', 'links-deposit-wallet-111104', 425, 100, 325,
               'XTR', 'settled', $2, $2, '', '', '')`,
      [customer, at],
    );
    const depositAllocation = (
      await client.query<{ id: string }>(
        `INSERT INTO wallet_walletallocation
           (grant_id, attempt_reference, amount, status, created_at)
         VALUES ($1, 'links-deposit-wallet-111104', 100, 'spent', $2)
         RETURNING id`,
        [depositGrant, at],
      )
    ).rows[0].id;
    await client.query(
      `INSERT INTO wallet_walletledgerentry
         (customer_id, grant_id, allocation_id, amount, created_at)
       VALUES ($1, $2, $3, -100, $4), ($1, $2, $3, 100, $4)`,
      [customer, depositGrant, depositAllocation, at],
    );

    const depositAttempt = (
      await client.query<{ id: string }>(
        `INSERT INTO payments_paymentattempt
           (customer_id, purpose, reference, invoice_payload, amount_due,
            credit_applied, external_amount, currency, status, expires_at,
            updated_at, approval_identity, approval_delivery,
            release_document_reference)
         VALUES ($1, 'deposit', 'links-deposit-external-111104',
                 'links-deposit-payload-111104', 425, 100, 325, 'XTR',
                 'settled', $2, $2, '', '', '') RETURNING id`,
        [customer, at],
      )
    ).rows[0].id;
    const depositReceipt = (
      await client.query<{ id: string }>(
        `INSERT INTO payments_paymentreceipt
           (customer_id, attempt_id, purpose, currency, amount,
            credit_applied, invoice_payload, telegram_payment_charge_id,
            provider_payment_charge_id, evidence, created_at)
         VALUES ($1, $2, 'deposit', 'XTR', 325, 100,
                 'links-deposit-payload-111104', 'links-deposit-charge-111104',
                 '', '{}', $3) RETURNING id`,
        [customer, depositAttempt, at],
      )
    ).rows[0].id;
    const workId = (
      await client.query<{ id: string }>(
        `INSERT INTO outbox_outboxwork
           (work_type, status, effect_key, target_version, payload,
            attempt_count, verification_attempt_count, next_retry_at,
            failure_reason, completed_at, created_at)
         VALUES ('refund', 'completed', 'links-refund-111104', 1, '{}', 0, 0,
                 $1, '', $1, $1) RETURNING id`,
        [at],
      )
    ).rows[0].id;
    const refundPortion = (
      await client.query<{ id: string }>(
        `INSERT INTO outbox_refundportion
           (work_id, portion_key, status, payment_receipt_id, amount,
            telegram_payment_charge_id, evidence, updated_at)
         VALUES ($1, 'links-external-portion-111104', 'completed', $2, 325,
                 '', '{"state":"completed"}', $3) RETURNING id`,
        [workId, depositReceipt, at],
      )
    ).rows[0].id;

    const finalGrant = (
      await client.query<{ id: string }>(
        `INSERT INTO wallet_walletgrant
           (customer_id, source_reference, amount, offering_scope, created_at)
         VALUES ($1, 'links-final-grant-111104', 425, '[]', $2) RETURNING id`,
        [customer, at],
      )
    ).rows[0].id;
    await client.query(
      `INSERT INTO wallet_walletledgerentry
         (customer_id, grant_id, allocation_id, amount, created_at)
       VALUES ($1, $2, NULL, 425, $3)`,
      [customer, finalGrant, at],
    );
    await client.query(
      `INSERT INTO payments_paymentattempt
         (customer_id, purpose, reference, amount_due, credit_applied,
          external_amount, currency, status, expires_at, updated_at,
          approval_identity, approval_delivery, release_document_reference)
       VALUES ($1, 'final_payment', 'links-final-attempt-111104', 425, 425, 0,
               'XTR', 'settled', $2, $2, '', '', '')`,
      [customer, at],
    );
    const finalAllocation = (
      await client.query<{ id: string }>(
        `INSERT INTO wallet_walletallocation
           (grant_id, attempt_reference, amount, status, created_at)
         VALUES ($1, 'links-final-attempt-111104', 425, 'spent', $2)
         RETURNING id`,
        [finalGrant, at],
      )
    ).rows[0].id;
    await client.query(
      `INSERT INTO wallet_walletledgerentry
         (customer_id, grant_id, allocation_id, amount, created_at)
       VALUES ($1, $2, $3, -425, $4)`,
      [customer, finalGrant, finalAllocation, at],
    );
    const revisionAttempt = (
      await client.query<{ id: string }>(
        `INSERT INTO payments_paymentattempt
           (customer_id, purpose, reference, invoice_payload, amount_due,
            credit_applied, external_amount, currency, status, expires_at,
            updated_at, approval_identity, approval_delivery,
            release_document_reference)
         VALUES ($1, 'revision_fee', 'links-revision-attempt-111104',
                 'links-revision-payload-111104', 100, 0, 100, 'XTR',
                 'settled', $2, $2, '', '', '') RETURNING id`,
        [customer, at],
      )
    ).rows[0].id;
    await client.query(
      `INSERT INTO payments_paymentreceipt
         (customer_id, attempt_id, purpose, currency, amount,
          credit_applied, invoice_payload, telegram_payment_charge_id,
          provider_payment_charge_id, evidence, created_at)
       VALUES ($1, $2, 'revision_fee', 'XTR', 100, 0,
               'links-revision-payload-111104', 'links-revision-charge-111104',
               '', '{}', $3)`,
      [customer, revisionAttempt, at],
    );

    const page = await fetchAdminPage(
      state,
      settledValueRange(reportDate),
      session,
    );
    expect(page.status, page.html.slice(0, 500)).toBe(200);
    const entries = Array.from(
      page.html.matchAll(
        /<li data-purpose="([^"]+)" data-source="([^"]+)" data-kind="([^"]+)" data-stars="(-?\d+)">\s*<a href="([^"]+)"/g,
      ),
      ([, purpose, source, kind, stars, href]) => ({
        purpose,
        source,
        kind,
        stars: Number(stars),
        href,
      }),
    );
    expect(entries).toHaveLength(6);
    expect(new Set(entries.map((entry) => entry.kind))).toEqual(
      new Set(["settlement", "reversal"]),
    );
    const totals: Record<string, number> = {
      "deposit-wallet": 0,
      "deposit-external": 0,
      "final_payment-wallet": 425,
      "final_payment-external": 0,
      "revision_fee-wallet": 0,
      "revision_fee-external": 100,
    };
    for (const key of Object.keys(totals)) {
      const [purpose, source] = key.split("-");
      const signed = entries
        .filter(
          (entry) => entry.purpose === purpose && entry.source === source,
        )
        .reduce((sum, entry) => sum + entry.stars, 0);
      expect(page.html).toContain(
        `<dd id="source-${purpose}-${source}-net">${signed}</dd>`,
      );
    }
    for (const purpose of ["deposit", "final_payment", "revision_fee"]) {
      const signed = entries
        .filter((entry) => entry.purpose === purpose)
        .reduce((sum, entry) => sum + entry.stars, 0);
      expect(page.html).toContain(
        `<dd id="purpose-${purpose}-net">${signed}</dd>`,
      );
    }
    expect(entries.reduce((sum, entry) => sum + entry.stars, 0)).toBe(525);
    expect(page.html).toContain('<dd id="net-settled">525</dd>');

    const assertSubtotalLink = (ddId: string, targetId: string) => {
      const match = page.html.match(
        new RegExp(
          `<dt><a href="(#[^"]+)"[^>]*>[^<]*</a></dt>\\s*<dd id="${ddId}">-?\\d+</dd>`,
        ),
      );
      expect(match, ddId).not.toBeNull();
      expect(match![1]).toBe(`#${targetId}`);
      expect(page.html).toContain(`id="${targetId}"`);
    };
    assertSubtotalLink("net-settled", "settled-entries");
    for (const purpose of ["deposit", "final_payment", "revision_fee"]) {
      assertSubtotalLink(
        `purpose-${purpose}-net`,
        `purpose-${purpose}-entries`,
      );
      for (const source of ["wallet", "external"]) {
        assertSubtotalLink(
          `source-${purpose}-${source}-net`,
          `entries-${purpose}-${source}`,
        );
      }
    }
    for (const entry of entries) {
      const detail = await fetchAdminPage(state, entry.href, session);
      expect(detail.status, entry.href).toBe(200);
    }
    expect(page.html).toContain(
      `/admin/outbox/refundportion/${refundPortion}/change/`,
    );
  } finally {
    await client.end();
  }
}, 30_000);
