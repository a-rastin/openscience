import pg from "pg";
import { expect, test } from "vitest";
import {
  createManagerSession,
  fetchAdminPage,
} from "../harness/admin";
import { readHarnessState } from "../harness/state";

test("Pending refunds show only unresolved portions and link the original Deposit until complete", async () => {
  const state = readHarnessState();
  const setClock = (now: unknown) =>
    fetch(`${state.telegramApiBaseUrl}/__control/clock`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ now }),
    });
  expect((await setClock("2027-01-01T10:00:00Z")).status).toBe(200);
  const session = await createManagerSession("refund-manager-110903");
  const client = new pg.Client({ ...state.database });
  await client.connect();
  let customerId: number | undefined;
  let orderId: number | undefined;
  let workId: number | undefined;
  const portionIds: number[] = [];
  try {
    customerId = (
      await client.query(
        `INSERT INTO access_customer (telegram_id, display_name)
         VALUES (110903, 'Refund Customer 110903')
         RETURNING id::int AS id`,
      )
    ).rows[0].id as number;
    orderId = (
      await client.query(
        `INSERT INTO orders_order
           (customer_id, reference, title, researcher_name, state, offering,
            intake_completed, version)
         VALUES ($1, 'worklist-refund-110903', 'Refund title 110903',
                 'Researcher', 'declined', 'thesis_proposal', TRUE, 2)
         RETURNING id::int AS id`,
        [customerId],
      )
    ).rows[0].id as number;
    const quoteId = (
      await client.query(
        `INSERT INTO quotes_quote (order_id, option, total, duration)
         VALUES ($1, 'standard', 850, 7) RETURNING id::int AS id`,
        [orderId],
      )
    ).rows[0].id as number;
    const depositId = (
      await client.query(
        `INSERT INTO payments_paymentobligation
           (quote_id, kind, amount, status, created_at)
         VALUES ($1, 'deposit', 425, 'paid', now()) RETURNING id::int AS id`,
        [quoteId],
      )
    ).rows[0].id as number;
    await client.query(
      `INSERT INTO payments_paymentobligation
         (quote_id, kind, amount, status, created_at)
       VALUES ($1, 'final_payment', 425, 'unpaid', now())`,
      [quoteId],
    );
    workId = (
      await client.query(
        `INSERT INTO outbox_outboxwork
           (work_type, status, effect_key, target_version, payload,
            attempt_count, verification_attempt_count, next_retry_at,
            failure_reason, created_at)
         VALUES ('refund', 'pending', $1, 2, $2::jsonb, 0, 0, NOW(), '', NOW())
         RETURNING id::int AS id`,
        [
          "refund:worklist-refund-110903:v2",
          JSON.stringify({
            order_reference: "worklist-refund-110903",
            telegram_id: 110903,
            deposit_obligation_id: depositId,
            deposit_amount: 425,
          }),
        ],
      )
    ).rows[0].id as number;
    const insertPortion = async (
      key: string,
      amount: number,
      status: string,
    ) => {
      const id = (
        await client.query(
          `INSERT INTO outbox_refundportion
             (work_id, portion_key, telegram_payment_charge_id, amount,
              status, evidence, updated_at)
           VALUES ($1, $2, $3, $4, $5, '{}'::jsonb, NOW())
           RETURNING id::int AS id`,
          [
            workId,
            key,
            key.startsWith("receipt") ? "refund-charge-110903" : "",
            amount,
            status,
          ],
        )
      ).rows[0].id as number;
      portionIds.push(id);
      return id;
    };
    const walletPortionId = await insertPortion(
      "allocation:pending-110903",
      100,
      "pending",
    );
    const receiptPortionId = await insertPortion(
      "receipt:pending-110903",
      325,
      "pending",
    );

    const page = await fetchAdminPage(state, "/admin/reports/work/", session);
    expect(page.status, page.html.slice(0, 500)).toBe(200);
    const getSection = (html: string) => {
      const start = html.indexOf('id="pending-refunds"');
      return html.slice(start, html.indexOf("</section>", start));
    };
    let section = getSection(page.html);
    expect(section).toContain(`/admin/outbox/outboxwork/${workId}/change/`);
    expect(section).toContain(
      `/admin/payments/paymentobligation/${depositId}/change/`,
    );
    expect(section).toContain("Original Deposit");
    expect(section).toContain("allocation:pending-110903");
    expect(section).toContain("receipt:pending-110903");
    expect(section).toContain("100 Stars");
    expect(section).toContain("325 Stars");
    expect(section).toContain("pending");

    await client.query(
      `UPDATE outbox_refundportion
       SET status = 'completed', evidence = '{"state":"completed"}'::jsonb,
           updated_at = NOW()
       WHERE id = $1`,
      [walletPortionId],
    );
    const partial = await fetchAdminPage(state, "/admin/reports/work/", session);
    expect(partial.status).toBe(200);
    section = getSection(partial.html);
    expect(section).not.toContain("allocation:pending-110903");
    expect(section).toContain("receipt:pending-110903");
    expect(section).toContain("325 Stars");
    expect(section).toContain(
      `/admin/payments/paymentobligation/${depositId}/change/`,
    );

    await client.query(
      `UPDATE outbox_refundportion
       SET status = 'completed', evidence = '{"state":"completed"}'::jsonb,
           updated_at = NOW()
       WHERE id = $1`,
      [receiptPortionId],
    );
    await client.query(
      `UPDATE outbox_outboxwork
       SET status = 'completed', completed_at = NOW()
       WHERE id = $1`,
      [workId],
    );
    const completed = await fetchAdminPage(
      state,
      "/admin/reports/work/",
      session,
    );
    expect(completed.status).toBe(200);
    section = getSection(completed.html);
    expect(section).not.toContain(`/admin/outbox/outboxwork/${workId}/change/`);
    expect(section).not.toContain(
      `/admin/payments/paymentobligation/${depositId}/change/`,
    );
    expect(section).not.toContain("receipt:pending-110903");
  } finally {
    if (portionIds.length > 0) {
      await client
        .query("DELETE FROM outbox_refundportion WHERE id = ANY($1)", [
          portionIds,
        ])
        .catch(() => {});
    }
    if (workId !== undefined) {
      await client
        .query("DELETE FROM outbox_outboxwork WHERE id = $1", [workId])
        .catch(() => {});
    }
    if (orderId !== undefined) {
      await client
        .query(
          `DELETE FROM payments_paymentobligation
           WHERE quote_id IN (SELECT id FROM quotes_quote WHERE order_id = $1)`,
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
    await setClock(null);
  }
}, 30_000);
