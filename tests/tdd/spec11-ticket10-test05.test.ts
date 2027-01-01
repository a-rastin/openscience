import pg from "pg";
import { expect, test } from "vitest";
import { createManagerSession, fetchAdminPage, postAdminForm } from "../harness/admin";
import {
  deleteReportRefundWork,
  externalStarsPath,
  externalStarsRange,
  reportCustomer,
  reportReceipt,
} from "../harness/reports";
import { readHarnessState } from "../harness/state";

test("Dashboard Stars totals reconcile to linked read-only receipts and refund portions", async () => {
  const state = readHarnessState();
  const session = await createManagerSession("manager-111005");
  const client = new pg.Client({ ...state.database, database: state.database.name });
  const path = externalStarsRange("1404/04/01");
  const instant = "2025-06-22T12:00:00Z";
  const effectKey = "trace-report-refund";
  await client.connect();
  try {
    const customer = await reportCustomer(client, 111005);
    const topUp = await reportReceipt(client, customer, "trace-top-up", 100, instant);
    const deposit = await reportReceipt(client, customer, "trace-deposit", 325, instant, "deposit");
    const { rows: [{ id: refund }] } = await client.query<{ id: string }>(
      `WITH work AS (
         INSERT INTO outbox_outboxwork
           (work_type, status, effect_key, target_version, payload, attempt_count,
            verification_attempt_count, next_retry_at, failure_reason, created_at)
         VALUES ('refund', 'pending', $3, 1, '{}', 1, 0, $2, '', $2)
         RETURNING id
       )
       INSERT INTO outbox_refundportion
         (work_id, portion_key, status, payment_receipt_id, amount,
          telegram_payment_charge_id, evidence, updated_at)
       SELECT id, 'trace-refund-portion', 'completed', $1, 325, 'trace-deposit',
           '{"state":"succeeded"}', $2
       FROM work RETURNING id`,
      [deposit, instant, effectKey],
    );
    const home = await fetchAdminPage(state, "/admin/", session);
    expect(home.status).toBe(200);
    expect(home.html.includes(`href="${externalStarsPath}"`)).toBe(true);
    const denied = await fetchAdminPage(state, path);
    expect(denied.status).toBe(302);
    expect(denied.location).toContain("/admin/login/");

    const page = await fetchAdminPage(state, path, session);
    expect(page.status).toBe(200);
    const entries = Array.from(
      page.html.matchAll(/<li data-stars="(-?\d+)">\s*<a href="([^"]+)"/g),
      ([, stars, href]) => ({ stars: Number(stars), href }),
    );
    const receiptUrl = (id: string) => `/admin/payments/paymentreceipt/${id}/change/`;
    const refundUrl = `/admin/outbox/refundportion/${refund}/change/`;
    expect(entries).toEqual([
      { stars: 100, href: receiptUrl(topUp) },
      { stars: 325, href: receiptUrl(deposit) },
      { stars: -325, href: refundUrl },
    ]);
    const signedSum = entries.reduce((sum, entry) => sum + entry.stars, 0);
    expect(page.html.match(/<dd id="gross-stars">(-?\d+)<\/dd>/)?.[1]).toBe("425");
    expect(page.html.match(/<dd id="refund-stars">(-?\d+)<\/dd>/)?.[1]).toBe("-325");
    expect(page.html.match(/<dd id="net-stars">(-?\d+)<\/dd>/)?.[1]).toBe(String(signedSum));

    for (const [url, marker] of [
      [receiptUrl(topUp), "trace-top-up"],
      [receiptUrl(deposit), "trace-deposit"],
      [refundUrl, "trace-refund-portion"],
    ]) {
      const detail = await fetchAdminPage(state, url, session);
      expect(detail.status).toBe(200);
      expect(detail.html.includes(marker)).toBe(true);
    }

    const forged = { amount: "9000", net_stars: "9000", status: "pending" };
    expect(page.csrfToken).not.toBe("");
    expect(page.csrfCookie).not.toBe("");
    expect((await postAdminForm(state, path, session, page, forged)).status).toBe(405);
    for (const href of [receiptUrl(deposit), refundUrl]) {
      expect((await postAdminForm(state, href, session, page, forged)).status).toBe(403);
    }
    const forgedGet = await fetchAdminPage(state, `${path}&net_stars=9000`, session);
    expect(forgedGet.html.match(/<dd id="net-stars">(-?\d+)<\/dd>/)?.[1]).toBe("100");
  } finally {
    try {
      await deleteReportRefundWork(client, effectKey);
    } finally {
      await client.end();
    }
  }
}, 30_000);
