import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import { expect, test } from "vitest";
import { createManagerSession, fetchAdminPage } from "../harness/admin";
import { readHarnessState } from "../harness/state";

test("Order detail shows selected Quote, Deposit and Final Payment separately with funding, instructions, documents and consent", async () => {
  const state = readHarnessState();
  const session = await createManagerSession("order-detail-manager-110402");
  const client = new pg.Client({ ...state.database });
  await client.connect();
  let customerId: number | undefined;
  let orderId: number | undefined;
  try {
    customerId = (
      await client.query(
        `INSERT INTO access_customer (telegram_id, display_name)
         VALUES (110402, 'Detail Customer 110402') RETURNING id::int AS id`,
      )
    ).rows[0].id as number;
    orderId = (
      await client.query(
        `INSERT INTO orders_order
           (customer_id, reference, title, researcher_name, state, offering,
            intake_completed, version)
         VALUES ($1, 'detail-order-110402', 'Detail order title 110402',
                 'Researcher', 'awaiting_review', 'thesis', TRUE, 1)
         RETURNING id::int AS id`,
        [customerId],
      )
    ).rows[0].id as number;
    const quoteId = (
      await client.query(
        `INSERT INTO quotes_quote (order_id, option, total, duration)
         VALUES ($1, 'rush', 850, 3) RETURNING id::int AS id`,
        [orderId],
      )
    ).rows[0].id as number;
    const obligationRows = await client.query(
      `INSERT INTO payments_paymentobligation (quote_id, kind, amount, status, created_at)
       VALUES ($1, 'deposit', 425, 'paid', now()),
              ($1, 'final_payment', 425, 'unpaid', now())
       RETURNING id::int AS id, kind`,
      [quoteId],
    );
    const depositId = obligationRows.rows.find(
      (row) => row.kind === "deposit",
    )!.id as number;
    await client.query(
      `INSERT INTO payments_paymentattempt
         (customer_id, purpose, obligation_id, reference, amount_due,
          credit_applied, external_amount, currency, status, invoice_payload,
          expires_at, created_at, updated_at)
       VALUES ($1, 'deposit', $2, 'detail-deposit-attempt-110402', 425,
               100, 325, 'XTR', 'settled', 'detail-payload-110402',
               now() + interval '30 minutes', now(), now())`,
      [customerId, depositId],
    );
    mkdirSync(state.privateDocumentRoot, { recursive: true });
    const sourceBytes = Buffer.from("%PDF-1.4\nDETAIL-SOURCE-110402\n%%EOF\n");
    const sourcePath = join(state.privateDocumentRoot, "detail-source-110402");
    writeFileSync(sourcePath, sourceBytes);
    const sourceId = (
      await client.query(
        `INSERT INTO orders_filereference
           (order_id, reference, purpose, available, storage_path, checksum,
            size, version)
         VALUES ($1, 'detail-source-110402', 'proposal', TRUE, $2, $3, $4, 1)
         RETURNING id::int AS id`,
        [
          orderId,
          sourcePath,
          createHash("sha256").update(sourceBytes).digest("hex"),
          sourceBytes.length,
        ],
      )
    ).rows[0].id as number;
    const draftId = (
      await client.query(
        `INSERT INTO orders_intakedraft
           (customer_id, order_id, reference, offering, current_step, status,
            created_at, updated_at)
         VALUES ($1, $2, 'detail-draft-110402', 'thesis', 'completed',
                 'completed', now(), now())
         RETURNING id::int AS id`,
        [customerId, orderId],
      )
    ).rows[0].id as number;
    await client.query(
      `INSERT INTO orders_intakeanswer (draft_id, field, value)
       VALUES ($1, 'title', to_jsonb('Detail order title 110402'::text)),
              ($1, 'instructions', to_jsonb('Keep <latest> instructions'::text)),
              ($1, 'proposal', to_jsonb('detail-source-110402'::text)),
              ($1, 'findings', to_jsonb('no'::text)),
              ($1, 'data', to_jsonb('no'::text))`,
      [draftId],
    );
    const consentId = (
      await client.query(
        `INSERT INTO orders_syntheticdataconsent
           (order_id, customer_id, wording, wording_version, accepted_at)
         VALUES ($1, $2, 'Synthetic terms wording 110402', 19,
                 '2027-01-01T10:00:00Z')
         RETURNING id::int AS id`,
        [orderId, customerId],
      )
    ).rows[0].id as number;

    const page = await fetchAdminPage(
      state,
      `/admin/orders/order/${orderId}/change/`,
      session,
    );
    expect(page.status, page.html.slice(0, 500)).toBe(200);
    expect(page.html).toContain("Rush · 850 Stars · 3 days");
    expect(page.html).toContain("Deposit");
    expect(page.html).toContain("Final Payment");
    expect(page.html).toContain(
      "425 Stars · 100 Wallet credits · 325 external Stars",
    );
    expect(page.html).toContain("425 Stars · unpaid");
    expect(page.html).toContain("Instructions");
    expect(page.html).toContain("Keep &lt;latest&gt; instructions");
    expect(page.html).toContain(
      `/admin/orders/order/${orderId}/documents/${sourceId}/`,
    );
    expect(page.html).toContain(
      `/admin/orders/syntheticdataconsent/${consentId}/change/`,
    );
    expect(page.html).toContain("Synthetic terms wording 110402");
    expect(page.html).toContain("Version 19");
    expect(page.html).toContain("110402 - Detail Customer 110402");
    expect(page.html).toContain("2027-01-01T10:00:00+00:00");
    expect(page.html).not.toContain("detail-payload-110402");
    expect(page.html).not.toContain(sourcePath);
  } finally {
    await client
      .query(
        `DELETE FROM audit_manageraction
         WHERE target_type = 'file_reference' AND target_id IN (
           SELECT id::text FROM orders_filereference WHERE order_id = $1
         )`,
        [orderId ?? -1],
      )
      .catch(() => {});
    if (orderId !== undefined) {
      await client
        .query(
          `DELETE FROM orders_intakeanswer
           WHERE draft_id IN (
             SELECT id FROM orders_intakedraft WHERE order_id = $1
           )`,
          [orderId],
        )
        .catch(() => {});
      await client
        .query("DELETE FROM orders_intakedraft WHERE order_id = $1", [orderId])
        .catch(() => {});
      await client
        .query("DELETE FROM orders_syntheticdataconsent WHERE order_id = $1", [
          orderId,
        ])
        .catch(() => {});
      await client
        .query(
          `DELETE FROM payments_paymentattempt
           WHERE obligation_id IN (
             SELECT id FROM payments_paymentobligation
             WHERE quote_id IN (
               SELECT id FROM quotes_quote WHERE order_id = $1
             )
           )`,
          [orderId],
        )
        .catch(() => {});
      await client
        .query(
          `DELETE FROM payments_paymentobligation
           WHERE quote_id IN (
             SELECT id FROM quotes_quote WHERE order_id = $1
           )`,
          [orderId],
        )
        .catch(() => {});
      await client
        .query("DELETE FROM quotes_quote WHERE order_id = $1", [orderId])
        .catch(() => {});
      await client
        .query("DELETE FROM orders_order WHERE id = $1", [orderId])
        .catch(() => {});
    }
    if (customerId !== undefined) {
      await client
        .query("DELETE FROM access_customer WHERE id = $1", [customerId])
        .catch(() => {});
    }
    await client.end();
  }
}, 60_000);
